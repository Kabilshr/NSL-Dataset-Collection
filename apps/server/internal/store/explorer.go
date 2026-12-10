package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
)

// ErrExplorerQuery marks invalid dataset-explorer parameters so the API can
// answer 400 instead of 500.
var ErrExplorerQuery = errors.New("invalid explorer query")

var explorerCategories = map[string]bool{
	"originals": true, "positive": true, "negative": true, "exports": true, "storage": true,
}

var explorerGroups = map[string]bool{
	"sign": true, "participant": true, "session": true, "category": true,
}

// ExplorerItem is one inventory row. Only the fields relevant to the category
// are populated; JSON tags are the locked wire shape (see openapi.yaml).
type ExplorerItem struct {
	ID       string `json:"id"`
	Category string `json:"category"`
	Name     string `json:"name"`
	Kind     string `json:"kind,omitempty"`
	Path     string `json:"path,omitempty"`

	SizeBytes int64 `json:"sizeBytes,omitempty"`
	FreeBytes int64 `json:"freeBytes,omitempty"`

	CreatedAtMs int64  `json:"createdAtMs,omitempty"`
	UpdatedAtMs *int64 `json:"updatedAtMs,omitempty"`
	DurationMs  *int64 `json:"durationMs,omitempty"`

	ParticipantCode string `json:"participantCode,omitempty"`
	SessionID       string `json:"sessionId,omitempty"`
	SampleID        string `json:"sampleId,omitempty"`
	ExportID        string `json:"exportId,omitempty"`

	SignID          string `json:"signId,omitempty"`
	LabelNe         string `json:"labelNe,omitempty"`
	LabelEn         string `json:"labelEn,omitempty"`
	ExpectedSignID  string `json:"expectedSignId,omitempty"`
	NegativeClass   string `json:"negativeClass,omitempty"`
	RepetitionIndex int    `json:"repetitionIndex,omitempty"`
	Version         int    `json:"version,omitempty"`
	ProcessingState string `json:"processingState,omitempty"`
	State           string `json:"state,omitempty"`
	Format          string `json:"format,omitempty"`
	SHA256          string `json:"sha256,omitempty"`
	MimeType        string `json:"mimeType,omitempty"`
	MediaAssetID    string `json:"mediaAssetId,omitempty"`
	LandmarkAssetID string `json:"landmarkAssetId,omitempty"`
	URL             string `json:"url,omitempty"`
	DownloadURL     string `json:"downloadUrl,omitempty"`
	PreviewURL      string `json:"previewUrl,omitempty"`
	Available       *bool  `json:"available,omitempty"`
	Note            string `json:"note,omitempty"`
	ManifestURL     string `json:"manifestUrl,omitempty"`
	ManifestSHA256  string `json:"manifestSha256,omitempty"`
	SampleCount     int    `json:"sampleCount,omitempty"`
	ExcludedCount   int    `json:"excludedCount,omitempty"`
	StartMs         *int64 `json:"startMs,omitempty"`
	EndMs           *int64 `json:"endMs,omitempty"`
	CompletedAtMs   *int64 `json:"completedAtMs,omitempty"`
}

// ExplorerFolder is one navigation group. Counts are membership counts: an item
// linked to several signs appears in each sign folder.
type ExplorerFolder struct {
	Key   string `json:"key"`
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// ExplorerQuery is a validated, read-only inventory request.
type ExplorerQuery struct {
	Category string
	Group    string
	Key      string
	Search   string
	Sort     string
	Limit    int
	Offset   int
}

func ValidExplorerCategory(c string) bool { return explorerCategories[c] }
func ValidExplorerGroup(g string) bool    { return explorerGroups[g] }

func boolPtr(v bool) *bool { return &v }

func likePattern(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + strings.ToLower(r.Replace(s)) + "%"
}

func likeArgs(pattern string, n int) []any {
	out := make([]any, n)
	for i := range out {
		out[i] = pattern
	}
	return out
}

func explorerOrder(sort, created, name, size, id string) string {
	dir := "DESC"
	switch sort {
	case "created":
		return created + " ASC, " + id + " ASC"
	case "name":
		return "LOWER(" + name + ") ASC, " + id + " ASC"
	case "name_desc":
		return "LOWER(" + name + ") DESC, " + id + " ASC"
	case "size":
		return size + " ASC, " + id + " ASC"
	case "size_desc":
		return size + " DESC, " + id + " ASC"
	default:
		return created + " " + dir + ", " + id + " ASC"
	}
}

func (s *Store) Explorer(ctx context.Context, in ExplorerQuery) ([]ExplorerFolder, []ExplorerItem, int, error) {
	if !ValidExplorerCategory(in.Category) {
		return nil, nil, 0, fmt.Errorf("%w: unknown category %q", ErrExplorerQuery, in.Category)
	}
	if !ValidExplorerGroup(in.Group) {
		return nil, nil, 0, fmt.Errorf("%w: unknown group %q", ErrExplorerQuery, in.Group)
	}
	q := in
	if q.Limit <= 0 {
		q.Limit = 50
	}
	if q.Limit > 200 {
		q.Limit = 200
	}
	if q.Offset < 0 {
		q.Offset = 0
	}
	if q.Offset > 1_000_000 {
		return nil, nil, 0, fmt.Errorf("%w: offset too large", ErrExplorerQuery)
	}
	if len(q.Search) > 200 {
		return nil, nil, 0, fmt.Errorf("%w: search is limited to 200 characters", ErrExplorerQuery)
	}
	switch q.Category {
	case "positive":
		return s.explorerSamples(ctx, q, false)
	case "negative":
		return s.explorerSamples(ctx, q, true)
	case "originals":
		return s.explorerOriginals(ctx, q)
	case "exports":
		return s.explorerExports(ctx, q)
	default:
		return s.explorerStorage(ctx, q)
	}
}

func scanExplorerFolders(rows *sql.Rows) ([]ExplorerFolder, error) {
	out := []ExplorerFolder{}
	for rows.Next() {
		var f ExplorerFolder
		if err := rows.Scan(&f.Key, &f.Name, &f.Count); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// --- samples (positive / negative) -----------------------------------------

const (
	sampleSignExpr = `CASE WHEN sm.label_ordinal=0 THEN COALESCE(NULLIF(sm.negative_class,''),'unlabeled')
		WHEN sm.corrected_label<>'' THEN sm.corrected_label
		ELSE COALESCE(sl.sign_id,'') END`
	sampleLabelExpr = `CASE WHEN sm.label_ordinal=0 THEN COALESCE(NULLIF(sm.negative_class,''),'Unlabeled')
		WHEN sm.corrected_label<>'' THEN COALESCE((SELECT vi.label_ne FROM vocabulary_items vi
			JOIN sessions sv ON sv.vocabulary_import_id=vi.import_id
			WHERE sv.id=sm.session_id AND vi.sign_id=sm.corrected_label LIMIT 1), sm.corrected_label)
		ELSE COALESCE(NULLIF(sl.label_ne,''), NULLIF(sl.sign_id,''), 'Unlabeled') END`
	// Folder names include the key so the UI can identify a sign while showing
	// its Nepali label; item labelNe stays the pure label.
	sampleFolderNameExpr = `CASE WHEN sm.label_ordinal=0 THEN COALESCE(NULLIF(sm.negative_class,''),'Unlabeled')
		WHEN sm.corrected_label<>'' THEN sm.corrected_label
		ELSE COALESCE(sl.sign_id || CASE WHEN COALESCE(sl.label_ne,'')='' THEN '' ELSE ' · '||sl.label_ne END,
			COALESCE(NULLIF(sl.label_ne,''),'Unlabeled')) END`
	sampleLabelEnExpr = `CASE WHEN sm.label_ordinal=0 THEN ''
		WHEN sm.corrected_label<>'' THEN COALESCE((SELECT vi.label_en FROM vocabulary_items vi
			JOIN sessions sv ON sv.vocabulary_import_id=vi.import_id
			WHERE sv.id=sm.session_id AND vi.sign_id=sm.corrected_label LIMIT 1), '')
		ELSE COALESCE(sl.label_en,'') END`
)

func (s *Store) explorerSamples(ctx context.Context, q ExplorerQuery, negative bool) ([]ExplorerFolder, []ExplorerItem, int, error) {
	from := ` FROM samples sm
		JOIN sessions s ON s.id=sm.session_id
		JOIN participants p ON p.id=s.participant_id
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal`
	where := []string{"sm.label_ordinal " + map[bool]string{true: "= 0", false: "> 0"}[negative]}
	args := []any{}
	if q.Search != "" {
		pat := likePattern(q.Search)
		where = append(where, `(LOWER(p.code) LIKE ? ESCAPE '\' OR LOWER(COALESCE(sl.sign_id,'')) LIKE ? ESCAPE '\' OR
			LOWER(COALESCE(sl.label_ne,'')) LIKE ? ESCAPE '\' OR LOWER(COALESCE(sl.label_en,'')) LIKE ? ESCAPE '\' OR
			LOWER(sm.corrected_label) LIKE ? ESCAPE '\' OR LOWER(sm.negative_class) LIKE ? ESCAPE '\' OR
			LOWER(sm.state) LIKE ? ESCAPE '\' OR LOWER(sm.session_id) LIKE ? ESCAPE '\')`)
		args = append(args, likeArgs(pat, 8)...)
	}
	baseWhere := strings.Join(where, " AND ")

	var groupKey, groupName string
	switch q.Group {
	case "participant":
		groupKey, groupName = "p.code", "p.code"
	case "session":
		groupKey = "sm.session_id"
		groupName = "p.code || ' · ' || SUBSTR(sm.session_id, -6)"
	case "category":
		groupKey, groupName = "sm.state", "sm.state"
	default: // sign
		groupKey, groupName = sampleSignExpr, sampleFolderNameExpr
	}
	folderQ := `SELECT ` + groupKey + ` AS k, MIN(` + groupName + `) AS n, COUNT(*) AS c` + from +
		` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFolders(rows)
	rows.Close()
	if err != nil {
		return nil, nil, 0, err
	}

	var keyCond string
	var keyArgs []any
	switch q.Group {
	case "participant":
		keyCond, keyArgs = "p.code = ?", []any{q.Key}
	case "session":
		keyCond, keyArgs = "sm.session_id = ?", []any{q.Key}
	case "category":
		keyCond, keyArgs = "sm.state = ?", []any{q.Key}
	default:
		keyCond, keyArgs = "("+sampleSignExpr+") = ?", []any{q.Key}
	}
	itemWhere := baseWhere
	itemArgs := append([]any{}, args...)
	if q.Key != "" {
		itemWhere += " AND " + keyCond
		itemArgs = append(itemArgs, keyArgs...)
	}

	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*)`+from+` WHERE `+itemWhere, itemArgs...).Scan(&total); err != nil {
		return nil, nil, 0, err
	}

	itemSelect := `SELECT sm.id, sm.session_id, p.code,
		COALESCE(sl.sign_id,''),
		` + sampleSignExpr + `, ` + sampleLabelExpr + `, ` + sampleLabelEnExpr + `, sm.negative_class,
		sm.repetition_index, sm.state, sm.start_ms, sm.end_ms, sm.version, sm.processing_state,
		sm.created_at_ms, sm.updated_at_ms,
		(SELECT id FROM media_assets WHERE sample_id=sm.id AND kind='clip'
			AND relpath LIKE '%-v'||sm.version||'.mp4' ORDER BY created_at_ms DESC LIMIT 1),
		(SELECT bytes FROM media_assets WHERE sample_id=sm.id AND kind='clip'
			AND relpath LIKE '%-v'||sm.version||'.mp4' ORDER BY created_at_ms DESC LIMIT 1),
		(SELECT id FROM media_assets WHERE sample_id=sm.id AND kind='landmarks'
			AND relpath LIKE '%-v'||sm.version||'.jsonl' ORDER BY created_at_ms DESC LIMIT 1)`
	order := explorerOrder(q.Sort, "sm.created_at_ms", sampleLabelExpr,
		"(COALESCE(sm.end_ms,0)-COALESCE(sm.start_ms,0))", "sm.id")
	itemQ := itemSelect + from + ` WHERE ` + itemWhere + ` ORDER BY ` + order + ` LIMIT ? OFFSET ?`
	itemArgs = append(itemArgs, q.Limit, q.Offset)
	rows, err = s.db.QueryContext(ctx, itemQ, itemArgs...)
	if err != nil {
		return nil, nil, 0, err
	}
	items := []ExplorerItem{}
	for rows.Next() {
		var it ExplorerItem
		var start, end, updated sql.NullInt64
		var clipID, landID sql.NullString
		var clipBytes sql.NullInt64
		var expectedSign string
		if err := rows.Scan(&it.ID, &it.SessionID, &it.ParticipantCode,
			&expectedSign,
			&it.SignID, &it.LabelNe, &it.LabelEn, &it.NegativeClass,
			&it.RepetitionIndex, &it.State, &start, &end, &it.Version, &it.ProcessingState,
			&it.CreatedAtMs, &updated, &clipID, &clipBytes, &landID); err != nil {
			rows.Close()
			return nil, nil, 0, err
		}
		it.Category = q.Category
		it.Kind = q.Category
		it.SampleID = it.ID
		it.ExpectedSignID = expectedSign
		it.StartMs, it.EndMs = toNullInt64(start), toNullInt64(end)
		it.UpdatedAtMs = toNullInt64(updated)
		if it.StartMs != nil && it.EndMs != nil && *it.EndMs > *it.StartMs {
			d := *it.EndMs - *it.StartMs
			it.DurationMs = &d
		}
		it.Name = it.LabelNe
		if it.Name == "" {
			it.Name = it.SignID
		}
		if it.Name == "" {
			it.Name = it.ID
		}
		if it.RepetitionIndex > 0 {
			it.Name = fmt.Sprintf("%s · r%d", it.Name, it.RepetitionIndex)
		}
		available := false
		if clipID.Valid && clipID.String != "" {
			available = true
			it.MediaAssetID = clipID.String
			it.URL = "/api/v1/explorer/assets/" + clipID.String + "/media"
			it.DownloadURL = it.URL + "?download=1"
			it.MimeType = "video/mp4"
			it.Available = boolPtr(true)
			if clipBytes.Valid {
				it.SizeBytes = clipBytes.Int64
			}
		} else {
			it.Available = boolPtr(false)
			it.Note = "no current processed clip"
		}
		_ = available
		if landID.Valid && landID.String != "" {
			it.LandmarkAssetID = landID.String
			it.PreviewURL = "/api/v1/explorer/assets/" + landID.String + "/preview"
		}
		items = append(items, it)
	}
	rows.Close()
	return folders, items, total, rows.Err()
}

// --- originals -------------------------------------------------------------

func (s *Store) explorerOriginals(ctx context.Context, q ExplorerQuery) ([]ExplorerFolder, []ExplorerItem, int, error) {
	from := ` FROM media_assets ma
		JOIN sessions s ON s.id=ma.session_id
		JOIN participants p ON p.id=s.participant_id`
	where := []string{"ma.kind='source'"}
	args := []any{}
	if q.Search != "" {
		pat := likePattern(q.Search)
		where = append(where, `(LOWER(p.code) LIKE ? ESCAPE '\' OR LOWER(ma.relpath) LIKE ? ESCAPE '\' OR
			LOWER(s.id) LIKE ? ESCAPE '\' OR LOWER(ma.format) LIKE ? ESCAPE '\')`)
		args = append(args, likeArgs(pat, 4)...)
	}
	baseWhere := strings.Join(where, " AND ")

	var folderQ string
	switch q.Group {
	case "sign":
		folderQ = `SELECT COALESCE(NULLIF(sl.sign_id,''),'unlabeled') AS k,
			MIN(COALESCE(sl.sign_id || CASE WHEN COALESCE(sl.label_ne,'')='' THEN '' ELSE ' · '||sl.label_ne END,
				COALESCE(NULLIF(sl.label_ne,''),'Unlabeled'))) AS n,
			COUNT(DISTINCT ma.id) AS c` + from + `
			JOIN session_labels sl ON sl.session_id=s.id
			WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	default:
		var groupKey, groupName string
		switch q.Group {
		case "participant":
			groupKey, groupName = "p.code", "p.code"
		case "session":
			groupKey = "s.id"
			groupName = "p.code || ' · ' || SUBSTR(s.id, -6)"
		default:
			groupKey = "COALESCE(NULLIF(ma.format,''),'unknown')"
			groupName = "COALESCE(NULLIF(ma.format,''),'unknown')"
		}
		folderQ = `SELECT ` + groupKey + ` AS k, ` + groupName + ` AS n, COUNT(*) AS c` + from +
			` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	}
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFolders(rows)
	rows.Close()
	if err != nil {
		return nil, nil, 0, err
	}

	var keyCond string
	var keyArgs []any
	switch q.Group {
	case "participant":
		keyCond, keyArgs = "p.code = ?", []any{q.Key}
	case "session":
		keyCond, keyArgs = "s.id = ?", []any{q.Key}
	case "category":
		keyCond, keyArgs = "COALESCE(NULLIF(ma.format,''),'unknown') = ?", []any{q.Key}
	default:
		keyCond = `EXISTS (SELECT 1 FROM session_labels slk WHERE slk.session_id=s.id
			AND COALESCE(NULLIF(slk.sign_id,''),'unlabeled') = ?)`
		keyArgs = []any{q.Key}
	}
	itemWhere := baseWhere
	itemArgs := append([]any{}, args...)
	if q.Key != "" {
		itemWhere += " AND " + keyCond
		itemArgs = append(itemArgs, keyArgs...)
	}

	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*)`+from+` WHERE `+itemWhere, itemArgs...).Scan(&total); err != nil {
		return nil, nil, 0, err
	}

	itemQ := `SELECT ma.id, s.id, p.code, ma.relpath, ma.bytes, ma.sha256, ma.duration_ms,
		ma.format, ma.created_at_ms, s.state` + from + ` WHERE ` + itemWhere +
		` ORDER BY ` + explorerOrder(q.Sort, "ma.created_at_ms", "ma.relpath", "ma.bytes", "ma.id") +
		` LIMIT ? OFFSET ?`
	itemArgs = append(itemArgs, q.Limit, q.Offset)
	rows, err = s.db.QueryContext(ctx, itemQ, itemArgs...)
	if err != nil {
		return nil, nil, 0, err
	}
	items := []ExplorerItem{}
	for rows.Next() {
		var it ExplorerItem
		var rel, sha string
		var dur sql.NullInt64
		if err := rows.Scan(&it.ID, &it.SessionID, &it.ParticipantCode, &rel, &it.SizeBytes, &sha,
			&dur, &it.Format, &it.CreatedAtMs, &it.State); err != nil {
			rows.Close()
			return nil, nil, 0, err
		}
		it.Category, it.Kind, it.Path = "originals", "original", rel
		it.SHA256 = sha
		it.DurationMs = toNullInt64(dur)
		it.Name = it.ParticipantCode + " original"
		if it.ParticipantCode == "" {
			it.Name = filepath.Base(rel)
		}
		it.MediaAssetID = it.ID
		it.URL = "/api/v1/explorer/assets/" + it.ID + "/media"
		it.DownloadURL = it.URL + "?download=1"
		it.MimeType = MediaMime("source", it.Format, rel)
		it.Available = boolPtr(true)
		items = append(items, it)
	}
	rows.Close()
	return folders, items, total, rows.Err()
}

// --- exports ---------------------------------------------------------------

const exportSignExpr = `CASE WHEN sm.label_ordinal=0 THEN COALESCE(NULLIF(sm.negative_class,''),'unlabeled')
	WHEN sm.corrected_label<>'' THEN sm.corrected_label
	ELSE COALESCE(sl.sign_id,'') END`

func (s *Store) explorerExports(ctx context.Context, q ExplorerQuery) ([]ExplorerFolder, []ExplorerItem, int, error) {
	where := []string{"1=1"}
	args := []any{}
	if q.Search != "" {
		pat := likePattern(q.Search)
		where = append(where, `(LOWER(e.name) LIKE ? ESCAPE '\' OR LOWER(e.state) LIKE ? ESCAPE '\' OR
			LOWER(e.id) LIKE ? ESCAPE '\')`)
		args = append(args, likeArgs(pat, 3)...)
	}
	baseWhere := strings.Join(where, " AND ")

	membership := ` JOIN export_items ei ON ei.export_id=e.id
		JOIN samples sm ON sm.id=ei.sample_id
		JOIN sessions s ON s.id=sm.session_id
		JOIN participants p ON p.id=s.participant_id
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal`
	var folderQ string
	switch q.Group {
	case "participant":
		folderQ = `SELECT p.code AS k, p.code AS n, COUNT(DISTINCT e.id) AS c
			FROM exports e` + membership + ` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	case "session":
		folderQ = `SELECT s.id AS k, p.code || ' · ' || SUBSTR(s.id, -6) AS n, COUNT(DISTINCT e.id) AS c
			FROM exports e` + membership + ` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	case "sign":
		folderQ = `SELECT (` + exportSignExpr + `) AS k,
			MIN(CASE WHEN sm.label_ordinal=0 THEN COALESCE(NULLIF(sm.negative_class,''),'Unlabeled')
				WHEN sm.corrected_label<>'' THEN sm.corrected_label
				ELSE COALESCE(sl.sign_id || CASE WHEN COALESCE(sl.label_ne,'')='' THEN '' ELSE ' · '||sl.label_ne END,
					COALESCE(NULLIF(sl.label_ne,''), NULLIF(sl.sign_id,''), 'Unlabeled')) END) AS n,
			COUNT(DISTINCT e.id) AS c
			FROM exports e` + membership + ` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	default:
		folderQ = `SELECT e.state AS k, e.state AS n, COUNT(*) AS c FROM exports e WHERE ` + baseWhere +
			` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	}
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFolders(rows)
	rows.Close()
	if err != nil {
		return nil, nil, 0, err
	}

	var keyCond string
	var keyArgs []any
	switch q.Group {
	case "participant":
		keyCond = `EXISTS (SELECT 1 FROM export_items eik JOIN samples smk ON smk.id=eik.sample_id
			JOIN sessions sk ON sk.id=smk.session_id JOIN participants pk ON pk.id=sk.participant_id
			WHERE eik.export_id=e.id AND pk.code=?)`
		keyArgs = []any{q.Key}
	case "session":
		keyCond = `EXISTS (SELECT 1 FROM export_items eik JOIN samples smk ON smk.id=eik.sample_id
			WHERE eik.export_id=e.id AND smk.session_id=?)`
		keyArgs = []any{q.Key}
	case "sign":
		signKey := strings.ReplaceAll(strings.ReplaceAll(exportSignExpr, "sm.", "smk."), "sl.", "slk.")
		keyCond = `EXISTS (SELECT 1 FROM export_items eik JOIN samples smk ON smk.id=eik.sample_id
			LEFT JOIN session_labels slk ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
			WHERE eik.export_id=e.id AND (` + signKey + `)=?)`
		keyArgs = []any{q.Key}
	default:
		keyCond, keyArgs = "e.state = ?", []any{q.Key}
	}
	itemWhere := baseWhere
	itemArgs := append([]any{}, args...)
	if q.Key != "" {
		itemWhere += " AND " + keyCond
		itemArgs = append(itemArgs, keyArgs...)
	}

	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM exports e WHERE `+itemWhere, itemArgs...).Scan(&total); err != nil {
		return nil, nil, 0, err
	}

	itemQ := `SELECT e.id, e.name, e.state, e.relpath, e.sample_count, e.excluded_count,
		e.manifest_sha256, e.created_at_ms, e.completed_at_ms, e.last_error
		FROM exports e WHERE ` + itemWhere +
		` ORDER BY ` + explorerOrder(q.Sort, "e.created_at_ms", "e.name", "e.sample_count", "e.id") +
		` LIMIT ? OFFSET ?`
	itemArgs = append(itemArgs, q.Limit, q.Offset)
	rows, err = s.db.QueryContext(ctx, itemQ, itemArgs...)
	if err != nil {
		return nil, nil, 0, err
	}
	items := []ExplorerItem{}
	for rows.Next() {
		var it ExplorerItem
		var completed sql.NullInt64
		if err := rows.Scan(&it.ID, &it.Name, &it.State, &it.Path, &it.SampleCount,
			&it.ExcludedCount, &it.ManifestSHA256, &it.CreatedAtMs, &completed, &it.Note); err != nil {
			rows.Close()
			return nil, nil, 0, err
		}
		it.Category, it.Kind = "exports", "export"
		it.ExportID = it.ID
		it.CompletedAtMs = toNullInt64(completed)
		if it.State == "succeeded" && it.Path != "" {
			it.ManifestURL = "/api/v1/exports/" + it.ID + "/manifest"
			it.Available = boolPtr(true)
		} else {
			it.Available = boolPtr(false)
		}
		items = append(items, it)
	}
	rows.Close()
	return folders, items, total, rows.Err()
}

// --- storage ---------------------------------------------------------------

func (s *Store) explorerStorage(ctx context.Context, q ExplorerQuery) ([]ExplorerFolder, []ExplorerItem, int, error) {
	from := ` FROM media_assets ma
		JOIN sessions s ON s.id=ma.session_id
		JOIN participants p ON p.id=s.participant_id
		LEFT JOIN volumes v ON v.id=s.volume_id`
	where := []string{"ma.kind IN ('source','clip','landmarks','features')"}
	args := []any{}
	if q.Search != "" {
		pat := likePattern(q.Search)
		where = append(where, `(LOWER(p.code) LIKE ? ESCAPE '\' OR LOWER(ma.relpath) LIKE ? ESCAPE '\' OR
			LOWER(ma.kind) LIKE ? ESCAPE '\' OR LOWER(s.id) LIKE ? ESCAPE '\')`)
		args = append(args, likeArgs(pat, 4)...)
	}
	baseWhere := strings.Join(where, " AND ")

	var folderQ string
	if q.Group == "sign" {
		folderQ = `WITH members AS (
			SELECT ma.id AS item_id,
				CASE WHEN ma.sample_id IS NOT NULL THEN
					(SELECT CASE WHEN smk.label_ordinal=0 THEN COALESCE(NULLIF(smk.negative_class,''),'unlabeled')
						WHEN smk.corrected_label<>'' THEN smk.corrected_label
						ELSE COALESCE(slk.sign_id,'') END
					 FROM samples smk LEFT JOIN session_labels slk
						ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
					 WHERE smk.id=ma.sample_id)
				ELSE COALESCE(NULLIF(slk2.sign_id,''),'unlabeled') END AS k,
				CASE WHEN ma.sample_id IS NOT NULL THEN
					(SELECT CASE WHEN smk.label_ordinal=0 THEN COALESCE(NULLIF(smk.negative_class,''),'Unlabeled')
						WHEN smk.corrected_label<>'' THEN smk.corrected_label
						ELSE COALESCE(slk.sign_id || CASE WHEN COALESCE(slk.label_ne,'')='' THEN '' ELSE ' · '||slk.label_ne END,
							COALESCE(NULLIF(slk.label_ne,''), NULLIF(slk.sign_id,''), 'Unlabeled')) END
					 FROM samples smk LEFT JOIN session_labels slk
						ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
					 WHERE smk.id=ma.sample_id)
				ELSE COALESCE(slk2.sign_id || CASE WHEN COALESCE(slk2.label_ne,'')='' THEN '' ELSE ' · '||slk2.label_ne END,
					COALESCE(NULLIF(slk2.label_ne,''), NULLIF(slk2.sign_id,''), 'Unlabeled')) END AS n
			FROM media_assets ma
			JOIN sessions s ON s.id=ma.session_id
			JOIN participants p ON p.id=s.participant_id
			LEFT JOIN session_labels slk2 ON ma.sample_id IS NULL AND slk2.session_id=s.id
			WHERE ` + baseWhere + `)
			SELECT k, MIN(n) AS n, COUNT(DISTINCT item_id) AS c FROM members
			GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	} else {
		var groupKey, groupName string
		switch q.Group {
		case "participant":
			groupKey, groupName = "p.code", "p.code"
		case "session":
			groupKey = "s.id"
			groupName = "p.code || ' · ' || SUBSTR(s.id, -6)"
		default:
			groupKey, groupName = "ma.kind", "ma.kind"
		}
		folderQ = `SELECT ` + groupKey + ` AS k, ` + groupName + ` AS n, COUNT(*) AS c` + from +
			` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	}
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFolders(rows)
	rows.Close()
	if err != nil {
		return nil, nil, 0, err
	}

	var keyCond string
	var keyArgs []any
	switch q.Group {
	case "participant":
		keyCond, keyArgs = "p.code = ?", []any{q.Key}
	case "session":
		keyCond, keyArgs = "s.id = ?", []any{q.Key}
	case "category":
		keyCond, keyArgs = "ma.kind = ?", []any{q.Key}
	default:
		keyCond = `((ma.sample_id IS NOT NULL AND
			(SELECT CASE WHEN smk.label_ordinal=0 THEN COALESCE(NULLIF(smk.negative_class,''),'unlabeled')
				WHEN smk.corrected_label<>'' THEN smk.corrected_label
				ELSE COALESCE(slk.sign_id,'') END
			 FROM samples smk LEFT JOIN session_labels slk
				ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
			 WHERE smk.id=ma.sample_id) = ?)
			OR (ma.sample_id IS NULL AND EXISTS (SELECT 1 FROM session_labels slk2
				WHERE slk2.session_id=s.id AND COALESCE(NULLIF(slk2.sign_id,''),'unlabeled') = ?)))`
		keyArgs = []any{q.Key, q.Key}
	}
	itemWhere := baseWhere
	itemArgs := append([]any{}, args...)
	if q.Key != "" {
		itemWhere += " AND " + keyCond
		itemArgs = append(itemArgs, keyArgs...)
	}

	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*)`+from+` WHERE `+itemWhere, itemArgs...).Scan(&total); err != nil {
		return nil, nil, 0, err
	}

	itemQ := `SELECT ma.id, s.id, p.code, ma.kind, ma.relpath, ma.bytes, ma.sha256, ma.duration_ms,
		ma.format, ma.created_at_ms,
		(SELECT COALESCE(NULLIF(smk.corrected_label,''), NULLIF(slk.sign_id,''), NULLIF(smk.negative_class,''))
		 FROM samples smk LEFT JOIN session_labels slk
			ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
		 WHERE smk.id=ma.sample_id),
		v.free_bytes` + from + ` WHERE ` + itemWhere +
		` ORDER BY ` + explorerOrder(q.Sort, "ma.created_at_ms", "ma.relpath", "ma.bytes", "ma.id") +
		` LIMIT ? OFFSET ?`
	itemArgs = append(itemArgs, q.Limit, q.Offset)
	rows, err = s.db.QueryContext(ctx, itemQ, itemArgs...)
	if err != nil {
		return nil, nil, 0, err
	}
	items := []ExplorerItem{}
	for rows.Next() {
		var it ExplorerItem
		var rel, sha string
		var dur, free sql.NullInt64
		var sign sql.NullString
		if err := rows.Scan(&it.ID, &it.SessionID, &it.ParticipantCode, &it.Kind, &rel, &it.SizeBytes,
			&sha, &dur, &it.Format, &it.CreatedAtMs, &sign, &free); err != nil {
			rows.Close()
			return nil, nil, 0, err
		}
		it.Category, it.Path = "storage", rel
		it.SHA256 = sha
		it.DurationMs = toNullInt64(dur)
		it.FreeBytes = free.Int64
		if sign.Valid {
			it.SignID = sign.String
		}
		it.Name = filepath.Base(rel)
		it.MediaAssetID = it.ID
		it.URL = "/api/v1/explorer/assets/" + it.ID + "/media"
		it.DownloadURL = it.URL + "?download=1"
		it.MimeType = MediaMime(it.Kind, it.Format, rel)
		if it.Kind == "landmarks" || it.Kind == "features" {
			it.PreviewURL = "/api/v1/explorer/assets/" + it.ID + "/preview"
		}
		it.Available = boolPtr(true)
		items = append(items, it)
	}
	rows.Close()
	return folders, items, total, rows.Err()
}

// --- asset access ----------------------------------------------------------

// AssetByID returns a registered asset. Explorer media endpoints accept only
// this lookup; no caller-supplied paths are ever resolved.
func (s *Store) AssetByID(ctx context.Context, id string) (MediaAsset, error) {
	var a MediaAsset
	var dur sql.NullInt64
	err := s.db.QueryRowContext(ctx,
		`SELECT id, session_id, COALESCE(sample_id,''), kind, relpath, bytes, sha256, duration_ms, format, model, model_version
		 FROM media_assets WHERE id=?`, id).
		Scan(&a.ID, &a.SessionID, &a.SampleID, &a.Kind, &a.RelPath, &a.Bytes, &a.SHA256, &dur, &a.Format, &a.Model, &a.ModelVersion)
	a.DurationMs = toNullInt64(dur)
	return a, err
}

func MediaMime(kind, format, rel string) string {
	switch strings.ToLower(filepath.Ext(rel)) {
	case ".webm":
		return "video/webm"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".jsonl", ".ndjson":
		return "application/x-ndjson"
	case ".json":
		return "application/json"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	}
	switch kind {
	case "source", "clip":
		if strings.HasPrefix(format, "mp4") {
			return "video/mp4"
		}
		return "video/webm"
	case "landmarks", "features":
		return "application/x-ndjson"
	}
	return "application/octet-stream"
}
