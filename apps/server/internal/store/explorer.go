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
	ThumbnailURL    string `json:"thumbnailUrl,omitempty"`
	Available       *bool  `json:"available,omitempty"`
	Note            string `json:"note,omitempty"`
	ManifestURL     string `json:"manifestUrl,omitempty"`
	ManifestSHA256  string `json:"manifestSha256,omitempty"`
	SampleCount     int    `json:"sampleCount,omitempty"`
	ExcludedCount   int    `json:"excludedCount,omitempty"`
	StartMs         *int64 `json:"startMs,omitempty"`
	EndMs           *int64 `json:"endMs,omitempty"`
	CompletedAtMs   *int64 `json:"completedAtMs,omitempty"`

	// Additive asset-version status. Values are current, stale or missing;
	// stale means an artifact is registered for an older annotation version.
	// Only sample-derived rows populate these fields.
	VideoStatus    string `json:"videoStatus,omitempty"`
	LandmarkStatus string `json:"landmarkStatus,omitempty"`

	// AssetVersion is the selected artifact's annotation version: the registered
	// sample_version metadata when present, otherwise the legacy -vN filename
	// suffix. It is display metadata and does not prove the file is readable.
	AssetVersion int `json:"assetVersion,omitempty"`

	// Internal presence-check inputs. These are never serialised: the API stats
	// only the rows on the returned page and then reports truthful availability.
	// Keeping the registered relative path here avoids a second database lookup
	// per item.
	CurrentClipPath     string `json:"-"`
	CurrentLandmarkPath string `json:"-"`
	ExportVolumeID      string `json:"-"`
}

// ExplorerCoverage reports current-version asset coverage for a folder's member
// samples. A member is counted as video/landmark covered only when a clip or
// landmark file registered for that sample's current version exists.
type ExplorerCoverage struct {
	Items     int `json:"items"`
	Video     int `json:"video"`
	Landmarks int `json:"landmarks"`
	Complete  int `json:"complete"`
}

// ExplorerFolder is one navigation group. Counts are membership counts: an item
// linked to several signs appears in each sign folder.
type ExplorerFolder struct {
	Key   string `json:"key"`
	Name  string `json:"name"`
	Count int    `json:"count"`

	// Coverage is populated for sample categories only (positive/negative).
	Coverage *ExplorerCoverage `json:"coverage,omitempty"`
	// SizeBytes sums registered asset bytes for originals/storage folders where
	// membership is one row per item. Sign folders omit it because a
	// session-wide artifact can appear under several signs.
	SizeBytes int64 `json:"sizeBytes,omitempty"`
}

// ExplorerQuery is a validated, read-only inventory request. Additive filters
// are empty/zero when unset. AssetVersion is the sample annotation version
// (0 means any); Video/Landmarks are "", "any", "present", "missing", "current"
// or "stale" (the UI's boolean form is accepted too).
type ExplorerQuery struct {
	Category string
	Group    string
	Key      string
	Search   string
	Sort     string
	Limit    int
	Offset   int

	Participant     string
	Session         string
	Sign            string
	NegativeClass   string
	ReviewState     string
	ProcessingState string
	AssetVersion    int
	Video           string
	Landmarks       string
	Volume          string
	VocabularySetID string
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

// explorerSortCols names the expressions available to each category. Empty
// expressions fall back to the registration time so an inapplicable sort can
// never produce invalid SQL.
type explorerSortCols struct {
	created     string
	name        string
	size        string
	duration    string
	participant string
	repetition  string
	id          string
}

func explorerOrder(sort string, c explorerSortCols) string {
	fallbackCreated := func(expr string) string {
		if expr == "" {
			return c.created
		}
		return expr
	}
	switch sort {
	case "created":
		return c.created + " ASC, " + c.id + " ASC"
	case "name":
		return "LOWER(" + c.name + ") ASC, " + c.id + " ASC"
	case "name_desc":
		return "LOWER(" + c.name + ") DESC, " + c.id + " ASC"
	case "size":
		return fallbackCreated(c.size) + " ASC, " + c.id + " ASC"
	case "size_desc":
		return fallbackCreated(c.size) + " DESC, " + c.id + " ASC"
	case "duration":
		return fallbackCreated(c.duration) + " ASC, " + c.id + " ASC"
	case "duration_desc":
		return fallbackCreated(c.duration) + " DESC, " + c.id + " ASC"
	case "participant":
		if c.participant == "" {
			return c.created + " ASC, " + c.id + " ASC"
		}
		return "LOWER(" + c.participant + ") ASC, " + c.id + " ASC"
	case "participant_desc":
		if c.participant == "" {
			return c.created + " DESC, " + c.id + " ASC"
		}
		return "LOWER(" + c.participant + ") DESC, " + c.id + " ASC"
	case "repetition":
		return fallbackCreated(c.repetition) + " ASC, " + c.id + " ASC"
	case "repetition_desc":
		return fallbackCreated(c.repetition) + " DESC, " + c.id + " ASC"
	default:
		return c.created + " DESC, " + c.id + " ASC"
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
	if err := normalizeExplorerFilters(&q); err != nil {
		return nil, nil, 0, err
	}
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

// scanExplorerFoldersCovered reads folders plus current-version asset coverage.
func scanExplorerFoldersCovered(rows *sql.Rows) ([]ExplorerFolder, error) {
	out := []ExplorerFolder{}
	for rows.Next() {
		var f ExplorerFolder
		var video, landmarks, complete int
		if err := rows.Scan(&f.Key, &f.Name, &f.Count, &video, &landmarks, &complete); err != nil {
			return nil, err
		}
		f.Coverage = &ExplorerCoverage{Items: f.Count, Video: video, Landmarks: landmarks, Complete: complete}
		out = append(out, f)
	}
	return out, rows.Err()
}

// scanExplorerFoldersSized reads folders plus a summed registered byte size.
func scanExplorerFoldersSized(rows *sql.Rows) ([]ExplorerFolder, error) {
	out := []ExplorerFolder{}
	for rows.Next() {
		var f ExplorerFolder
		if err := rows.Scan(&f.Key, &f.Name, &f.Count, &f.SizeBytes); err != nil {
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
	if q.Participant != "" {
		c, a := participantCond("p", q.Participant)
		where = append(where, c)
		args = append(args, a...)
	}
	if q.Session != "" {
		where = append(where, "sm.session_id = ?")
		args = append(args, q.Session)
	}
	if q.Volume != "" {
		where = append(where, "s.volume_id = ?")
		args = append(args, q.Volume)
	}
	if q.VocabularySetID != "" {
		where = append(where, vocabularySetSessionCond("s"))
		args = append(args, q.VocabularySetID)
	}
	// Filters are applied here, before COUNT and LIMIT/OFFSET, so total, pages
	// and folders describe the same filtered inventory.
	fc, fa := sampleFilterConds(q.filters(), "sm", "sl", true)
	where = append(where, fc...)
	args = append(args, fa...)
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
	// Coverage counts current-version artifacts only (a clip/landmark from an
	// older annotation version is stale, not covered). It follows the unfiltered
	// key semantics: folders stay stable while an item page is selected.
	//
	// A correlated subquery picks the current artifact id and joins that row,
	// so coverage needs one lookup per artifact kind instead of a separate
	// EXISTS probe for every member row.
	members := `SELECT ` + groupKey + ` AS k, ` + groupName + ` AS n,
		CASE WHEN cc.id IS NULL THEN 0 ELSE 1 END AS hv,
		CASE WHEN lc.id IS NULL THEN 0 ELSE 1 END AS hl` + from + `
		LEFT JOIN media_assets cc ON cc.id = (SELECT id FROM media_assets
			WHERE sample_id=sm.id AND kind='clip'
			AND ` + assetVersionMatchSQL("media_assets", "sm", "clip") + `
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1)
		LEFT JOIN media_assets lc ON lc.id = (SELECT id FROM media_assets
			WHERE sample_id=sm.id AND kind='landmarks'
			AND ` + assetVersionMatchSQL("media_assets", "sm", "landmarks") + `
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1)
		WHERE ` + baseWhere
	folderQ := `WITH members AS (` + members + `)
		SELECT k, MIN(n) AS n, COUNT(*) AS c,
			COALESCE(SUM(hv),0) AS video,
			COALESCE(SUM(hl),0) AS landmarks,
			COALESCE(SUM(hv*hl),0) AS complete
		FROM members GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFoldersCovered(rows)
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

	// One indexed join per artifact kind replaces separate id/bytes/relpath
	// lookups. The "any" path subselect is evaluated only when that kind has no
	// current artifact, which is exactly when stale detection needs it.
	itemFrom := from + `
		LEFT JOIN media_assets cc ON cc.id = (SELECT id FROM media_assets
			WHERE sample_id=sm.id AND kind='clip'
			AND ` + assetVersionMatchSQL("media_assets", "sm", "clip") + `
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1)
		LEFT JOIN media_assets lc ON lc.id = (SELECT id FROM media_assets
			WHERE sample_id=sm.id AND kind='landmarks'
			AND ` + assetVersionMatchSQL("media_assets", "sm", "landmarks") + `
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1)`
	itemSelect := `SELECT sm.id, sm.session_id, p.code,
		COALESCE(sl.sign_id,''),
		` + sampleSignExpr + `, ` + sampleLabelExpr + `, ` + sampleLabelEnExpr + `, sm.negative_class,
		sm.repetition_index, sm.state, sm.start_ms, sm.end_ms, sm.version, sm.processing_state,
		sm.created_at_ms, sm.updated_at_ms,
		cc.id, cc.bytes, lc.id, cc.relpath, cc.sample_version,
		CASE WHEN cc.id IS NULL THEN (SELECT relpath FROM media_assets
			WHERE sample_id=sm.id AND kind='clip'
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1) END,
		CASE WHEN cc.id IS NULL THEN (SELECT sample_version FROM media_assets
			WHERE sample_id=sm.id AND kind='clip'
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1) END,
		lc.relpath, lc.sample_version,
		CASE WHEN lc.id IS NULL THEN (SELECT relpath FROM media_assets
			WHERE sample_id=sm.id AND kind='landmarks'
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1) END,
		CASE WHEN lc.id IS NULL THEN (SELECT sample_version FROM media_assets
			WHERE sample_id=sm.id AND kind='landmarks'
			ORDER BY created_at_ms DESC, rowid DESC LIMIT 1) END`
	durationExpr := "(COALESCE(sm.end_ms,0)-COALESCE(sm.start_ms,0))"
	order := explorerOrder(q.Sort, explorerSortCols{
		created: "sm.created_at_ms", name: sampleLabelExpr, size: durationExpr, duration: durationExpr,
		participant: "p.code", repetition: "sm.repetition_index", id: "sm.id",
	})
	itemQ := itemSelect + itemFrom + ` WHERE ` + itemWhere + ` ORDER BY ` + order + ` LIMIT ? OFFSET ?`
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
		var clipBytes, clipVersion, landVersion sql.NullInt64
		var anyClipVersion, anyLandVersion sql.NullInt64
		var expectedSign string
		var clipCurrent, clipAny, landCurrent, landAny bool
		var currentClipRel, anyClipRel, currentLandRel, anyLandRel sql.NullString
		if err := rows.Scan(&it.ID, &it.SessionID, &it.ParticipantCode,
			&expectedSign,
			&it.SignID, &it.LabelNe, &it.LabelEn, &it.NegativeClass,
			&it.RepetitionIndex, &it.State, &start, &end, &it.Version, &it.ProcessingState,
			&it.CreatedAtMs, &updated, &clipID, &clipBytes, &landID, &currentClipRel,
			&clipVersion, &anyClipRel, &anyClipVersion, &currentLandRel, &landVersion,
			&anyLandRel, &anyLandVersion); err != nil {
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
		clipCurrent = clipID.Valid && clipID.String != ""
		clipAny = clipCurrent || anyClipRel.Valid
		landCurrent = landID.Valid && landID.String != ""
		landAny = landCurrent || anyLandRel.Valid
		it.VideoStatus = assetStatus(clipCurrent, clipAny)
		it.LandmarkStatus = assetStatus(landCurrent, landAny)
		it.CurrentClipPath = currentClipRel.String
		it.CurrentLandmarkPath = currentLandRel.String
		switch {
		case currentClipRel.Valid:
			it.AssetVersion = assetVersion(clipVersion, currentClipRel.String)
		case anyClipRel.Valid:
			it.AssetVersion = assetVersion(anyClipVersion, anyClipRel.String)
		case currentLandRel.Valid:
			it.AssetVersion = assetVersion(landVersion, currentLandRel.String)
		case anyLandRel.Valid:
			it.AssetVersion = assetVersion(anyLandVersion, anyLandRel.String)
		}
		if clipID.Valid && clipID.String != "" {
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
			switch it.VideoStatus {
			case "stale":
				it.Note = "clip is registered for an older version"
			default:
				it.Note = "no current processed clip"
			}
		}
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
	if q.Participant != "" {
		c, a := participantCond("p", q.Participant)
		where = append(where, c)
		args = append(args, a...)
	}
	if q.Session != "" {
		where = append(where, "s.id = ?")
		args = append(args, q.Session)
	}
	if q.Volume != "" {
		where = append(where, "s.volume_id = ?")
		args = append(args, q.Volume)
	}
	if q.VocabularySetID != "" {
		where = append(where, vocabularySetSessionCond("s"))
		args = append(args, q.VocabularySetID)
	}
	// Originals are session-level; a sign filter follows the recorded labels so
	// it agrees with sign folders even when no sample exists for the label.
	if q.Sign != "" {
		where = append(where, `EXISTS (SELECT 1 FROM session_labels slf WHERE slf.session_id=s.id
			AND COALESCE(NULLIF(slf.sign_id,''),'unlabeled') = ?)`)
		args = append(args, q.Sign)
	}
	// Other sample filters require at least one matching sample in the session.
	if c, a := sessionSampleExistsCond(q.filters(), "s.id", false); c != "" {
		where = append(where, c)
		args = append(args, a...)
	}
	if q.Search != "" {
		pat := likePattern(q.Search)
		where = append(where, `(LOWER(p.code) LIKE ? ESCAPE '\' OR LOWER(ma.relpath) LIKE ? ESCAPE '\' OR
			LOWER(s.id) LIKE ? ESCAPE '\' OR LOWER(ma.format) LIKE ? ESCAPE '\')`)
		args = append(args, likeArgs(pat, 4)...)
	}
	baseWhere := strings.Join(where, " AND ")

	var folderQ string
	if q.Group == "sign" {
		// Size is omitted for sign folders: a session-level artifact is listed
		// once per label, so summing bytes here would double count it.
		folderQ = `SELECT COALESCE(NULLIF(sl.sign_id,''),'unlabeled') AS k,
			MIN(COALESCE(sl.sign_id || CASE WHEN COALESCE(sl.label_ne,'')='' THEN '' ELSE ' · '||sl.label_ne END,
				COALESCE(NULLIF(sl.label_ne,''),'Unlabeled'))) AS n,
			COUNT(DISTINCT ma.id) AS c, 0 AS b` + from + `
			JOIN session_labels sl ON sl.session_id=s.id
			WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	} else {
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
		folderQ = `SELECT ` + groupKey + ` AS k, ` + groupName + ` AS n, COUNT(*) AS c, COALESCE(SUM(ma.bytes),0) AS b` + from +
			` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	}
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFoldersSized(rows)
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
		` ORDER BY ` + explorerOrder(q.Sort, explorerSortCols{
		created: "ma.created_at_ms", name: "ma.relpath", size: "ma.bytes", duration: "ma.duration_ms",
		participant: "p.code", id: "ma.id",
	}) + ` LIMIT ? OFFSET ?`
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
	if q.Volume != "" {
		where = append(where, "e.volume_id = ?")
		args = append(args, q.Volume)
	}
	// Sample-derived filters (including participant/session) match an export when
	// at least one bundled sample matches.
	if c, a := exportSampleExistsCond(q.filters(), "e.id"); c != "" {
		where = append(where, c)
		args = append(args, a...)
	}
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
		e.manifest_sha256, e.created_at_ms, e.completed_at_ms, e.last_error, e.volume_id
		FROM exports e WHERE ` + itemWhere +
		` ORDER BY ` + explorerOrder(q.Sort, explorerSortCols{
		created: "e.created_at_ms", name: "e.name", size: "e.sample_count", id: "e.id",
	}) + ` LIMIT ? OFFSET ?`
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
			&it.ExcludedCount, &it.ManifestSHA256, &it.CreatedAtMs, &completed, &it.Note,
			&it.ExportVolumeID); err != nil {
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
	if q.Participant != "" {
		c, a := participantCond("p", q.Participant)
		where = append(where, c)
		args = append(args, a...)
	}
	if q.Session != "" {
		where = append(where, "s.id = ?")
		args = append(args, q.Session)
	}
	if q.Volume != "" {
		where = append(where, "s.volume_id = ?")
		args = append(args, q.Volume)
	}
	if q.VocabularySetID != "" {
		where = append(where, vocabularySetSessionCond("s"))
		args = append(args, q.VocabularySetID)
	}
	if q.Sign != "" {
		where = append(where, storageSignCond())
		args = append(args, q.Sign, q.Sign)
	}
	// Remaining sample filters: sample-derived assets follow their own sample;
	// session-wide artifacts follow any matching sample in the session.
	if c, a := storageSampleFilterConds(q.filters()); c != "" {
		where = append(where, c)
		args = append(args, a...)
	}
	if c, a := storageModalityConds(q.filters()); len(c) > 0 {
		where = append(where, strings.Join(c, " AND "))
		args = append(args, a...)
	}
	if q.Search != "" {
		pat := likePattern(q.Search)
		where = append(where, `(LOWER(p.code) LIKE ? ESCAPE '\' OR LOWER(ma.relpath) LIKE ? ESCAPE '\' OR
			LOWER(ma.kind) LIKE ? ESCAPE '\' OR LOWER(s.id) LIKE ? ESCAPE '\')`)
		args = append(args, likeArgs(pat, 4)...)
	}
	baseWhere := strings.Join(where, " AND ")

	var folderQ string
	if q.Group == "sign" {
		// Joining the sample and its label snapshot once per asset replaces two
		// correlated subqueries per row; a session-wide asset (sample_id IS NULL)
		// still expands across the session labels for membership.
		folderQ = `WITH members AS (
			SELECT ma.id AS item_id,
				CASE
					WHEN ma.sample_id IS NULL THEN COALESCE(NULLIF(wsl.sign_id,''),'unlabeled')
					WHEN ssm.id IS NULL THEN NULL
					WHEN ssm.label_ordinal=0 THEN COALESCE(NULLIF(ssm.negative_class,''),'unlabeled')
					WHEN ssm.corrected_label<>'' THEN ssm.corrected_label
					ELSE COALESCE(ssl.sign_id,'')
				END AS k,
				CASE
					WHEN ma.sample_id IS NULL THEN
						COALESCE(wsl.sign_id || CASE WHEN COALESCE(wsl.label_ne,'')='' THEN '' ELSE ' · '||wsl.label_ne END,
							COALESCE(NULLIF(wsl.label_ne,''), NULLIF(wsl.sign_id,''), 'Unlabeled'))
					WHEN ssm.id IS NULL THEN NULL
					WHEN ssm.label_ordinal=0 THEN COALESCE(NULLIF(ssm.negative_class,''),'Unlabeled')
					WHEN ssm.corrected_label<>'' THEN ssm.corrected_label
					ELSE COALESCE(ssl.sign_id || CASE WHEN COALESCE(ssl.label_ne,'')='' THEN '' ELSE ' · '||ssl.label_ne END,
						COALESCE(NULLIF(ssl.label_ne,''), NULLIF(ssl.sign_id,''), 'Unlabeled'))
				END AS n
			FROM media_assets ma
			JOIN sessions s ON s.id=ma.session_id
			JOIN participants p ON p.id=s.participant_id
			LEFT JOIN samples ssm ON ssm.id=ma.sample_id
			LEFT JOIN session_labels ssl ON ssl.session_id=ssm.session_id AND ssl.ordinal=ssm.label_ordinal
			LEFT JOIN session_labels wsl ON ma.sample_id IS NULL AND wsl.session_id=s.id
			WHERE ` + baseWhere + `)
			SELECT k, MIN(n) AS n, COUNT(DISTINCT item_id) AS c, 0 AS b FROM members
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
		folderQ = `SELECT ` + groupKey + ` AS k, ` + groupName + ` AS n, COUNT(*) AS c,
			COALESCE(SUM(ma.bytes),0) AS b` + from +
			` WHERE ` + baseWhere + ` GROUP BY k ORDER BY LOWER(n) ASC, k ASC`
	}
	rows, err := s.db.QueryContext(ctx, folderQ, args...)
	if err != nil {
		return nil, nil, 0, err
	}
	folders, err := scanExplorerFoldersSized(rows)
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
		keyCond, keyArgs = storageSignCond(), []any{q.Key, q.Key}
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

	itemFrom := from + `
		LEFT JOIN samples sms ON sms.id=ma.sample_id
		LEFT JOIN session_labels sls ON sls.session_id=sms.session_id AND sls.ordinal=sms.label_ordinal`
	itemQ := `SELECT ma.id, s.id, p.code, ma.kind, ma.relpath, ma.bytes, ma.sha256, ma.duration_ms,
		ma.format, ma.created_at_ms, ma.sample_version,
		COALESCE(NULLIF(sms.corrected_label,''), NULLIF(sls.sign_id,''), NULLIF(sms.negative_class,'')),
		v.free_bytes,
		COALESCE(sms.id,''), COALESCE(sms.version,0), COALESCE(sms.repetition_index,0),
		CASE WHEN ma.sample_id IS NULL THEN 0 ELSE ` + sampleClipCurrentExpr("sms") + ` END,
		CASE WHEN ma.sample_id IS NULL THEN 0 ELSE ` + sampleClipAnyExpr("sms") + ` END,
		CASE WHEN ma.sample_id IS NULL THEN 0 ELSE ` + sampleLandmarkCurrentExpr("sms") + ` END,
		CASE WHEN ma.sample_id IS NULL THEN 0 ELSE ` + sampleLandmarkAnyExpr("sms") + ` END` + itemFrom +
		` WHERE ` + itemWhere +
		` ORDER BY ` + explorerOrder(q.Sort, explorerSortCols{
		created: "ma.created_at_ms", name: "ma.relpath", size: "ma.bytes", duration: "ma.duration_ms",
		participant: "p.code",
		repetition:  "COALESCE((SELECT smr.repetition_index FROM samples smr WHERE smr.id=ma.sample_id), -1)",
		id:          "ma.id",
	}) + ` LIMIT ? OFFSET ?`
	itemArgs = append(itemArgs, q.Limit, q.Offset)
	rows, err = s.db.QueryContext(ctx, itemQ, itemArgs...)
	if err != nil {
		return nil, nil, 0, err
	}
	items := []ExplorerItem{}
	for rows.Next() {
		var it ExplorerItem
		var rel, sha, sampleID string
		var dur, free, assetVersion sql.NullInt64
		var sign sql.NullString
		var version, repetition int
		var clipCurrent, clipAny, landCurrent, landAny int
		if err := rows.Scan(&it.ID, &it.SessionID, &it.ParticipantCode, &it.Kind, &rel, &it.SizeBytes,
			&sha, &dur, &it.Format, &it.CreatedAtMs, &assetVersion, &sign, &free,
			&sampleID, &version, &repetition,
			&clipCurrent, &clipAny, &landCurrent, &landAny); err != nil {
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
		if sampleID != "" {
			it.SampleID = sampleID
			it.Version = version
			it.RepetitionIndex = repetition
			it.VideoStatus = assetStatus(clipCurrent != 0, clipAny != 0)
			it.LandmarkStatus = assetStatus(landCurrent != 0, landAny != 0)
		}
		if it.Kind == "clip" || it.Kind == "landmarks" {
			if assetVersion.Valid && assetVersion.Int64 > 0 {
				it.AssetVersion = int(assetVersion.Int64)
			} else {
				it.AssetVersion = assetVersionFromRel(rel)
			}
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
	return scanMediaAsset(s.db.QueryRowContext(ctx,
		`SELECT `+mediaAssetCols+` FROM media_assets WHERE id=?`, id))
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
