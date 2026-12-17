package store

import (
	"database/sql"
	"fmt"
	"strconv"
	"strings"
)

// This file holds the additive dataset-explorer filters. They are applied in
// SQL before COUNT/LIMIT/OFFSET so paging and totals stay consistent, and they
// only read registered metadata: no disk scan, no file move, no job creation.

// explorerAssetStatusValues are the accepted values for the video/landmarks
// filters. An empty value and "any" mean "do not constrain".
var explorerAssetStatusValues = map[string]bool{
	"": true, "any": true, "present": true, "missing": true, "current": true, "stale": true,
}

// explorerFilters is the validated, trimmed filter set for one request.
type explorerFilters struct {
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

func (q ExplorerQuery) filters() explorerFilters {
	return explorerFilters{
		Participant:     q.Participant,
		Session:         q.Session,
		Sign:            q.Sign,
		NegativeClass:   q.NegativeClass,
		ReviewState:     q.ReviewState,
		ProcessingState: q.ProcessingState,
		AssetVersion:    q.AssetVersion,
		Video:           q.Video,
		Landmarks:       q.Landmarks,
		Volume:          q.Volume,
		VocabularySetID: q.VocabularySetID,
	}
}

// normalizeAssetStatus accepts the boolean wire form the UI sends (1/true) in
// addition to the explicit status names. "1" means "has a current asset", the
// same thing the UI means by its Video/Landmarks filter.
func normalizeAssetStatus(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "ready":
		return "current"
	case "0", "false", "no":
		return ""
	default:
		return strings.ToLower(strings.TrimSpace(v))
	}
}

// normalizeExplorerFilters trims and validates the additive query fields. It
// returns ErrExplorerQuery so the API can answer 400, never 500.
func normalizeExplorerFilters(q *ExplorerQuery) error {
	q.Participant = strings.TrimSpace(q.Participant)
	q.Session = strings.TrimSpace(q.Session)
	q.Sign = strings.TrimSpace(q.Sign)
	q.NegativeClass = strings.TrimSpace(q.NegativeClass)
	q.ReviewState = strings.TrimSpace(q.ReviewState)
	q.ProcessingState = strings.TrimSpace(q.ProcessingState)
	q.Video = normalizeAssetStatus(q.Video)
	q.Landmarks = normalizeAssetStatus(q.Landmarks)
	q.Volume = strings.TrimSpace(q.Volume)
	q.VocabularySetID = strings.TrimSpace(q.VocabularySetID)

	for name, v := range map[string]string{
		"participant": q.Participant, "session": q.Session, "sign": q.Sign,
		"negativeClass": q.NegativeClass, "reviewState": q.ReviewState,
		"processingState": q.ProcessingState, "volume": q.Volume,
		"vocabularySetId": q.VocabularySetID,
	} {
		if len(v) > 200 {
			return fmt.Errorf("%w: %s is limited to 200 characters", ErrExplorerQuery, name)
		}
	}
	if q.AssetVersion < 0 || q.AssetVersion > 9_999_999 {
		return fmt.Errorf("%w: assetVersion is out of range", ErrExplorerQuery)
	}
	if !explorerAssetStatusValues[q.Video] {
		return fmt.Errorf("%w: unknown video filter %q", ErrExplorerQuery, q.Video)
	}
	if !explorerAssetStatusValues[q.Landmarks] {
		return fmt.Errorf("%w: unknown landmarks filter %q", ErrExplorerQuery, q.Landmarks)
	}
	// A storage row is a registered asset, so "missing" is not a property of the
	// row. Returning the opposite modality (the old behaviour) was misleading.
	// Reject it instead; the storage view should not offer Missing.
	if q.Category == "storage" && (q.Video == "missing" || q.Landmarks == "missing") {
		return fmt.Errorf("%w: missing is not a storage asset filter", ErrExplorerQuery)
	}
	return nil
}

// assetVersion resolves the display annotation version for a registered
// artifact: authoritative sample_version metadata wins, and NULL legacy rows
// fall back to the historical -vN filename suffix.
func assetVersion(version sql.NullInt64, rel string) int {
	if version.Valid && version.Int64 > 0 {
		return int(version.Int64)
	}
	return assetVersionFromRel(rel)
}

// assetVersionFromRel reads the -vN suffix the pipeline writes into legacy clip
// and landmark file names. It is display/provenance metadata only; it never
// resolves a path or proves a file exists.
func assetVersionFromRel(rel string) int {
	base := rel
	if i := strings.LastIndex(base, "/"); i >= 0 {
		base = base[i+1:]
	}
	if i := strings.LastIndex(base, "."); i > 0 {
		base = base[:i]
	}
	if i := strings.LastIndex(base, "-v"); i >= 0 {
		if n, err := strconv.Atoi(base[i+2:]); err == nil && n > 0 {
			return n
		}
	}
	return 0
}

// explorerSignExpr is the effective sign of a sample: corrections win, then the
// session-label snapshot, and negatives fall back to their class.
func explorerSignExpr(sample, label string) string {
	return `CASE WHEN ` + sample + `.label_ordinal=0 THEN COALESCE(NULLIF(` + sample + `.negative_class,''),'unlabeled')
		WHEN ` + sample + `.corrected_label<>'' THEN ` + sample + `.corrected_label
		ELSE COALESCE(` + label + `.sign_id,'') END`
}

// assetVersionMatchSQL matches an asset to a sample's annotation version using
// authoritative metadata when present, with the legacy -vN filename suffix as
// the migration fallback for historical rows.
func assetVersionMatchSQL(asset, sample, kind string) string {
	ext := "mp4"
	if kind == "landmarks" {
		ext = "jsonl"
	}
	return `(` + asset + `.sample_version = ` + sample + `.version OR
		(` + asset + `.sample_version IS NULL AND ` + asset + `.relpath LIKE '%-v'||` + sample + `.version||'.` + ext + `'))`
}

// sampleClipCurrentExpr reports whether a clip rendered for the sample's current
// annotation version is registered. New rows carry sample_version metadata;
// legacy rows fall back to the historical -vN filename suffix.
func sampleClipCurrentExpr(sample string) string {
	return `EXISTS (SELECT 1 FROM media_assets ma_cc WHERE ma_cc.sample_id=` + sample + `.id
		AND ma_cc.kind='clip' AND ` + assetVersionMatchSQL("ma_cc", sample, "clip") + `)`
}

func sampleClipAnyExpr(sample string) string {
	return `EXISTS (SELECT 1 FROM media_assets ma_ca WHERE ma_ca.sample_id=` + sample + `.id
		AND ma_ca.kind='clip')`
}

func sampleLandmarkCurrentExpr(sample string) string {
	return `EXISTS (SELECT 1 FROM media_assets ma_lc WHERE ma_lc.sample_id=` + sample + `.id
		AND ma_lc.kind='landmarks' AND ` + assetVersionMatchSQL("ma_lc", sample, "landmarks") + `)`
}

func sampleLandmarkAnyExpr(sample string) string {
	return `EXISTS (SELECT 1 FROM media_assets ma_la WHERE ma_la.sample_id=` + sample + `.id
		AND ma_la.kind='landmarks')`
}

// assetStatusCond turns a status filter into SQL against the current/any
// expressions for one artifact kind.
func assetStatusCond(current, any, status string) string {
	switch status {
	case "", "any":
		return ""
	case "current":
		return "(" + current + ")"
	case "present":
		return "(" + any + ")"
	case "missing":
		return "NOT (" + any + ")"
	case "stale":
		return "(NOT (" + current + ") AND (" + any + "))"
	default:
		return ""
	}
}

func assetStatus(current, any bool) string {
	switch {
	case current:
		return "current"
	case any:
		return "stale"
	default:
		return "missing"
	}
}

// vocabularySetSessionCond restricts rows to sessions with an explicit
// set-version origin in the requested set. Legacy origin-less sessions are
// never guessed into a set, so an opt-in set filter excludes them.
func vocabularySetSessionCond(sessionAlias string) string {
	return `EXISTS (SELECT 1 FROM session_vocabulary_origins svo_vocab
		WHERE svo_vocab.session_id=` + sessionAlias + `.id AND svo_vocab.vocabulary_set_id = ?)`
}

// participantCond matches by participant code (what the UI shows) or by id.
func participantCond(alias, value string) (string, []any) {
	return "(" + alias + ".code = ? OR " + alias + ".id = ?)", []any{value, value}
}

func processingStateCond(alias, state string) (string, []any) {
	if state == "not_processed" || state == "none" {
		return "COALESCE(" + alias + ".processing_state,'') IN ('','not_processed')", nil
	}
	return alias + ".processing_state = ?", []any{state}
}

// sampleFilterConds builds predicates for fields that live on a sample row.
// Participant, session and volume are handled by the caller because they are
// reachable directly from every category.
func sampleFilterConds(f explorerFilters, sm, sl string, includeSign bool) ([]string, []any) {
	conds := []string{}
	args := []any{}
	add := func(cond string, a ...any) {
		conds = append(conds, cond)
		args = append(args, a...)
	}
	if includeSign && f.Sign != "" {
		add("("+explorerSignExpr(sm, sl)+") = ?", f.Sign)
	}
	if f.NegativeClass != "" {
		add("COALESCE(NULLIF("+sm+".negative_class,''),'unlabeled') = ?", f.NegativeClass)
	}
	if f.ReviewState != "" {
		add(sm+".state = ?", f.ReviewState)
	}
	if f.ProcessingState != "" {
		c, a := processingStateCond(sm, f.ProcessingState)
		add(c, a...)
	}
	if f.AssetVersion > 0 {
		add(sm+".version = ?", f.AssetVersion)
	}
	if c := assetStatusCond(sampleClipCurrentExpr(sm), sampleClipAnyExpr(sm), f.Video); c != "" {
		add(c)
	}
	if c := assetStatusCond(sampleLandmarkCurrentExpr(sm), sampleLandmarkAnyExpr(sm), f.Landmarks); c != "" {
		add(c)
	}
	return conds, args
}

// sessionSampleExistsCond constrains a session-level row (an original or a
// session-wide feature file) to sessions that have at least one matching sample.
func sessionSampleExistsCond(f explorerFilters, sessionExpr string, includeSign bool) (string, []any) {
	conds, args := sampleFilterConds(f, "smf", "slf", includeSign)
	if len(conds) == 0 {
		return "", nil
	}
	return `EXISTS (SELECT 1 FROM samples smf
		LEFT JOIN session_labels slf ON slf.session_id=smf.session_id AND slf.ordinal=smf.label_ordinal
		WHERE smf.session_id=` + sessionExpr + ` AND ` + strings.Join(conds, " AND ") + `)`, args
}

// exportSampleExistsCond constrains an export to bundles containing at least
// one matching sample.
func exportSampleExistsCond(f explorerFilters, exportExpr string) (string, []any) {
	conds := []string{}
	args := []any{}
	if f.Participant != "" {
		c, a := participantCond("pf", f.Participant)
		conds = append(conds, c)
		args = append(args, a...)
	}
	if f.Session != "" {
		conds = append(conds, "sf.id = ?")
		args = append(args, f.Session)
	}
	if f.VocabularySetID != "" {
		conds = append(conds, `EXISTS (SELECT 1 FROM session_vocabulary_origins svo_vocab
			WHERE svo_vocab.session_id=sf.id AND svo_vocab.vocabulary_set_id = ?)`)
		args = append(args, f.VocabularySetID)
	}
	sc, sa := sampleFilterConds(f, "smf", "slf", true)
	conds = append(conds, sc...)
	args = append(args, sa...)
	if len(conds) == 0 {
		return "", nil
	}
	return `EXISTS (SELECT 1 FROM export_items eif
		JOIN samples smf ON smf.id=eif.sample_id
		JOIN sessions sf ON sf.id=smf.session_id
		JOIN participants pf ON pf.id=sf.participant_id
		LEFT JOIN session_labels slf ON slf.session_id=smf.session_id AND slf.ordinal=smf.label_ordinal
		WHERE eif.export_id=` + exportExpr + ` AND ` + strings.Join(conds, " AND ") + `)`, args
}

// storageSignCond matches a storage asset by effective sign: sample-derived
// artifacts use their sample, session-wide artifacts use the session labels.
func storageSignCond() string {
	return `((ma.sample_id IS NOT NULL AND
		(SELECT ` + explorerSignExpr("smk", "slk") + ` FROM samples smk
			LEFT JOIN session_labels slk ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
			WHERE smk.id=ma.sample_id) = ?)
		OR (ma.sample_id IS NULL AND EXISTS (SELECT 1 FROM session_labels slk2
			WHERE slk2.session_id=s.id AND COALESCE(NULLIF(slk2.sign_id,''),'unlabeled') = ?)))`
}

// storageAssetCurrentExpr is true when the row is a current-version artifact of
// its sample (source and session-level features are unversioned and current).
func storageAssetCurrentExpr(video bool) string {
	if video {
		return `(ma.kind='source' OR (ma.kind='clip' AND EXISTS (
			SELECT 1 FROM samples smv WHERE smv.id=ma.sample_id
			AND ` + assetVersionMatchSQL("ma", "smv", "clip") + `)))`
	}
	return `(ma.kind='features' OR (ma.kind='landmarks' AND EXISTS (
		SELECT 1 FROM samples smv WHERE smv.id=ma.sample_id
		AND ` + assetVersionMatchSQL("ma", "smv", "landmarks") + `)))`
}

// storageKindStatusCond filters storage rows by artifact modality or
// current-version match. This is intentionally asset-based: selecting Video in
// the storage view must not list landmark files of a sample that has a video.
// "missing" is rejected earlier because every row is a registered asset.
func storageKindStatusCond(kind, status string) string {
	video := kind == "video"
	present := "ma.kind IN ('source','clip')"
	if !video {
		present = "ma.kind IN ('landmarks','features')"
	}
	switch status {
	case "", "any":
		return ""
	case "present", "1", "true":
		return present
	case "current":
		return "(" + present + " AND " + storageAssetCurrentExpr(video) + ")"
	case "stale":
		return "(" + present + " AND NOT " + storageAssetCurrentExpr(video) + ")"
	default:
		return ""
	}
}

func storageModalityConds(f explorerFilters) ([]string, []any) {
	conds := []string{}
	if c := storageKindStatusCond("video", f.Video); c != "" {
		conds = append(conds, c)
	}
	if c := storageKindStatusCond("landmarks", f.Landmarks); c != "" {
		conds = append(conds, c)
	}
	return conds, nil
}

// storageSampleFilterConds applies the remaining sample-level filters to a
// storage row. Sample-derived assets match their own sample; session-wide
// artifacts (source, features) match when the session has one matching sample.
// Video/landmarks are handled separately because for a storage row they
// describe the artifact itself, not a linked sample.
func storageSampleFilterConds(f explorerFilters) (string, []any) {
	f.Video, f.Landmarks = "", ""
	linked, args := sampleFilterConds(f, "smk", "slk", false)
	if len(linked) == 0 {
		return "", nil
	}
	cond := `(ma.sample_id IS NOT NULL AND EXISTS (
		SELECT 1 FROM samples smk
		LEFT JOIN session_labels slk ON slk.session_id=smk.session_id AND slk.ordinal=smk.label_ordinal
		WHERE smk.id=ma.sample_id AND ` + strings.Join(linked, " AND ") + `))`
	sess, sessArgs := sessionSampleExistsCond(f, "s.id", false)
	if sess == "" {
		return cond, args
	}
	return `(` + cond + ` OR (ma.sample_id IS NULL AND ` + sess + `))`, append(args, sessArgs...)
}
