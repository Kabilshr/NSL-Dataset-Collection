package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"nslcollector/internal/ids"
)

var (
	ErrVocabularySetArchived          = errors.New("vocabulary set is archived")
	ErrVocabularySetVersionNotCurrent = errors.New("vocabulary set version is not current")
	ErrVocabularySetVersionNotFound   = errors.New("vocabulary set version not found")
	ErrVocabularyIdentityConflict     = errors.New("vocabulary identity conflict")
	ErrInvalidVocabularyInput         = errors.New("invalid vocabulary input")
)

// VocabularyIdentityConflictError carries the actionable cross-set sign_id
// label conflicts that prevent accepting a new set/version.
type VocabularyIdentityConflictError struct {
	Conflicts []VocabularyIdentityConflict
}

func (e *VocabularyIdentityConflictError) Error() string {
	if len(e.Conflicts) == 0 {
		return ErrVocabularyIdentityConflict.Error()
	}
	c := e.Conflicts[0]
	if c.SetID == "" && c.SetName == "" {
		return fmt.Sprintf(
			"%s: sign ID %q has inconsistent labels within the same version (existing %q/%q, new %q/%q)",
			ErrVocabularyIdentityConflict.Error(), c.SignID,
			c.ExistingLabelNe, c.ExistingLabelEn, c.NewLabelNe, c.NewLabelEn,
		)
	}
	return fmt.Sprintf(
		"%s: sign ID %q already uses different labels in set %q (existing %q/%q, new %q/%q)",
		ErrVocabularyIdentityConflict.Error(), c.SignID, c.SetName,
		c.ExistingLabelNe, c.ExistingLabelEn, c.NewLabelNe, c.NewLabelEn,
	)
}

func (e *VocabularyIdentityConflictError) Unwrap() error { return ErrVocabularyIdentityConflict }

type sqlQueryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func normalizeVocabularyName(name string) (string, error) {
	n := strings.TrimSpace(name)
	if n == "" {
		return "", fmt.Errorf("%w: name is required", ErrInvalidVocabularyInput)
	}
	if utf8.RuneCountInString(n) > 120 {
		return "", fmt.Errorf("%w: name must be at most 120 characters", ErrInvalidVocabularyInput)
	}
	return n, nil
}

func validateDefaultRepetitions(v int) error {
	if v < 1 || v > 20 {
		return fmt.Errorf("%w: defaultRepetitions must be between 1 and 20", ErrInvalidVocabularyInput)
	}
	return nil
}

func validateClientRequestID(id string) error {
	if id != "" && utf8.RuneCountInString(id) < 8 {
		return fmt.Errorf("%w: clientRequestId must be at least 8 characters", ErrInvalidVocabularyInput)
	}
	return nil
}

func loadVocabularyItems(ctx context.Context, q sqlQueryer, importID string) ([]VocabularyRow, error) {
	if strings.TrimSpace(importID) == "" {
		return nil, fmt.Errorf("%w: sourceImportId is required", ErrInvalidVocabularyInput)
	}
	var exists int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM vocabulary_imports WHERE id=?`, importID).Scan(&exists); err != nil {
		return nil, err
	}
	if exists == 0 {
		return nil, fmt.Errorf("%w: unknown vocabulary import %q", ErrInvalidVocabularyInput, importID)
	}
	rows, err := q.QueryContext(ctx,
		`SELECT ordinal, sign_id, label_ne, label_en, kind, COALESCE(repetitions,0)
		 FROM vocabulary_items WHERE import_id=? ORDER BY ordinal, rowid`, importID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []VocabularyRow{}
	for rows.Next() {
		var r VocabularyRow
		if err := rows.Scan(&r.Ordinal, &r.SignID, &r.LabelNe, &r.LabelEn, &r.Kind, &r.Repetitions); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func normalizeSetSelections(importRows []VocabularyRow, raw []VocabularySetSelection) ([]VocabularySetSelection, []VocabularyRow, error) {
	if len(raw) == 0 {
		return nil, nil, fmt.Errorf("%w: at least one selection is required", ErrInvalidVocabularyInput)
	}
	byOrdinal := make(map[int]VocabularyRow, len(importRows))
	for _, r := range importRows {
		byOrdinal[r.Ordinal] = r
	}
	seen := make(map[int]bool, len(raw))
	out := make([]VocabularySetSelection, 0, len(raw))
	selectedRows := make([]VocabularyRow, 0, len(raw))
	for _, sel := range raw {
		if sel.Ordinal < 1 {
			return nil, nil, fmt.Errorf("%w: selection ordinal must be >= 1", ErrInvalidVocabularyInput)
		}
		row, ok := byOrdinal[sel.Ordinal]
		if !ok {
			return nil, nil, fmt.Errorf("%w: selected ordinal %d does not exist in the source import", ErrInvalidVocabularyInput, sel.Ordinal)
		}
		if seen[sel.Ordinal] {
			return nil, nil, fmt.Errorf("%w: duplicate selection ordinal %d", ErrInvalidVocabularyInput, sel.Ordinal)
		}
		seen[sel.Ordinal] = true
		norm := VocabularySetSelection{Ordinal: sel.Ordinal}
		if sel.RepetitionOverride != nil {
			v := *sel.RepetitionOverride
			if v < 1 || v > 20 {
				return nil, nil, fmt.Errorf("%w: repetitionOverride must be between 1 and 20", ErrInvalidVocabularyInput)
			}
			norm.RepetitionOverride = &v
		}
		out = append(out, norm)
		selectedRows = append(selectedRows, row)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Ordinal < out[j].Ordinal })
	sort.Slice(selectedRows, func(i, j int) bool { return selectedRows[i].Ordinal < selectedRows[j].Ordinal })
	return out, selectedRows, nil
}

// VocabularyIdentityConflicts reports cross-set sign_id label conflicts. Only
// the current version of each other set participates, and excludeSetID removes
// the target set so an immutable next version may change its own labels
// without rewriting history.
func (s *Store) VocabularyIdentityConflicts(ctx context.Context, rows []VocabularyRow, excludeSetID string) ([]VocabularyIdentityConflict, error) {
	return vocabularyIdentityConflicts(ctx, s.db, rows, excludeSetID)
}

func vocabularyIdentityConflicts(ctx context.Context, q sqlQueryer, rows []VocabularyRow, excludeSetID string) ([]VocabularyIdentityConflict, error) {
	type desiredLabel struct {
		labelNe string
		labelEn string
		signID  string
	}
	desired := make(map[string]desiredLabel, len(rows))
	conflicts := []VocabularyIdentityConflict{}
	for _, r := range rows {
		key := canonicalVocabularyText(r.SignID)
		if key == "" {
			continue
		}
		prev, exists := desired[key]
		if exists {
			if canonicalVocabularyText(prev.labelNe) != canonicalVocabularyText(r.LabelNe) ||
				canonicalVocabularyText(prev.labelEn) != canonicalVocabularyText(r.LabelEn) {
				conflicts = append(conflicts, VocabularyIdentityConflict{
					SignID:          r.SignID,
					ExistingLabelNe: prev.labelNe,
					ExistingLabelEn: prev.labelEn,
					NewLabelNe:      r.LabelNe,
					NewLabelEn:      r.LabelEn,
				})
			}
			continue
		}
		desired[key] = desiredLabel{
			labelNe: r.LabelNe, labelEn: r.LabelEn, signID: r.SignID,
		}
	}
	if len(desired) == 0 {
		return nil, nil
	}
	existing, err := q.QueryContext(ctx, `
		SELECT vs.id, vs.name, vsv.version_no, vi.sign_id, vi.label_ne, vi.label_en
		FROM vocabulary_sets vs
		JOIN vocabulary_set_versions vsv ON vsv.id = vs.current_version_id
		JOIN vocabulary_set_selections sel ON sel.version_id = vsv.id
		JOIN vocabulary_items vi ON vi.import_id = vsv.source_import_id AND vi.ordinal = sel.ordinal
		WHERE (? = '' OR vs.id <> ?)
		ORDER BY vs.created_at_ms, vs.id, vi.ordinal`, excludeSetID, excludeSetID)
	if err != nil {
		return nil, err
	}
	defer existing.Close()
	seen := map[string]bool{}
	for existing.Next() {
		var c VocabularyIdentityConflict
		var signID, labelNe, labelEn string
		if err := existing.Scan(&c.SetID, &c.SetName, &c.VersionNo, &signID, &labelNe, &labelEn); err != nil {
			return nil, err
		}
		key := canonicalVocabularyText(signID)
		want, ok := desired[key]
		if !ok {
			continue
		}
		if canonicalVocabularyText(labelNe) == canonicalVocabularyText(want.labelNe) &&
			canonicalVocabularyText(labelEn) == canonicalVocabularyText(want.labelEn) {
			continue
		}
		dedupe := c.SetID + "\x00" + key
		if seen[dedupe] {
			continue
		}
		seen[dedupe] = true
		c.SignID = signID
		c.ExistingLabelNe = labelNe
		c.ExistingLabelEn = labelEn
		c.NewLabelNe = want.labelNe
		c.NewLabelEn = want.labelEn
		conflicts = append(conflicts, c)
	}
	if err := existing.Err(); err != nil {
		return nil, err
	}
	sort.Slice(conflicts, func(i, j int) bool {
		if conflicts[i].SignID != conflicts[j].SignID {
			return conflicts[i].SignID < conflicts[j].SignID
		}
		return conflicts[i].SetID < conflicts[j].SetID
	})
	return conflicts, nil
}

const vocabularySetSelect = `SELECT vs.id, vs.name, vs.created_at_ms, vs.updated_at_ms, vs.archived_at_ms,
	vs.current_version_id, vsv.version_no, vsv.source_import_id, vi.source_name, vi.sha256, vi.format,
	(SELECT COUNT(*) FROM vocabulary_items it WHERE it.import_id=vsv.source_import_id),
	(SELECT COUNT(*) FROM vocabulary_set_selections sel WHERE sel.version_id=vsv.id),
	vsv.default_repetitions,
	COALESCE((SELECT SUM(COALESCE(sel.repetition_override,
		CASE WHEN it.repetitions IS NOT NULL AND it.repetitions > 0 THEN it.repetitions ELSE vsv.default_repetitions END))
		FROM vocabulary_set_selections sel
		JOIN vocabulary_items it ON it.import_id=vsv.source_import_id AND it.ordinal=sel.ordinal
		WHERE sel.version_id=vsv.id), 0)
	FROM vocabulary_sets vs
	JOIN vocabulary_set_versions vsv ON vsv.id=vs.current_version_id
	JOIN vocabulary_imports vi ON vi.id=vsv.source_import_id`

func scanVocabularySet(sc interface{ Scan(...any) error }) (VocabularySet, error) {
	var v VocabularySet
	var archived sql.NullInt64
	err := sc.Scan(&v.ID, &v.Name, &v.CreatedAtMs, &v.UpdatedAtMs, &archived,
		&v.CurrentVersionID, &v.VersionNo, &v.SourceImportID, &v.SourceName, &v.SHA256, &v.Format,
		&v.SignCount, &v.SelectedSignCount, &v.DefaultRepetitions, &v.TotalAttempts)
	if err != nil {
		return v, err
	}
	v.ArchivedAtMs = toNullInt64(archived)
	return v, nil
}

func (s *Store) getVocabularySetSummary(ctx context.Context, q sqlQueryer, id string) (VocabularySet, error) {
	v, err := scanVocabularySet(q.QueryRowContext(ctx, vocabularySetSelect+` WHERE vs.id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return v, ErrNotFound
	}
	return v, err
}

func (s *Store) ListVocabularySets(ctx context.Context, includeArchived bool) ([]VocabularySet, error) {
	q := vocabularySetSelect
	if !includeArchived {
		q += ` WHERE vs.archived_at_ms IS NULL`
	}
	q += ` ORDER BY vs.updated_at_ms DESC, vs.created_at_ms DESC, vs.id ASC`
	rows, err := s.db.QueryContext(ctx, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []VocabularySet{}
	for rows.Next() {
		v, err := scanVocabularySet(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) GetVocabularySet(ctx context.Context, id string) (VocabularySetDetail, error) {
	var detail VocabularySetDetail
	set, err := s.getVocabularySetSummary(ctx, s.db, id)
	if err != nil {
		return detail, err
	}
	detail.Set = set
	rows, err := s.db.QueryContext(ctx, `
		SELECT vsv.id, vsv.set_id, vsv.version_no, vsv.source_import_id, vi.source_name, vi.sha256, vi.format,
			(SELECT COUNT(*) FROM vocabulary_items it WHERE it.import_id=vsv.source_import_id),
			(SELECT COUNT(*) FROM vocabulary_set_selections sel WHERE sel.version_id=vsv.id),
			vsv.default_repetitions,
			COALESCE((SELECT SUM(COALESCE(sel.repetition_override,
				CASE WHEN it.repetitions IS NOT NULL AND it.repetitions > 0 THEN it.repetitions ELSE vsv.default_repetitions END))
				FROM vocabulary_set_selections sel
				JOIN vocabulary_items it ON it.import_id=vsv.source_import_id AND it.ordinal=sel.ordinal
				WHERE sel.version_id=vsv.id), 0),
			vsv.created_at_ms
		FROM vocabulary_set_versions vsv
		JOIN vocabulary_imports vi ON vi.id=vsv.source_import_id
		WHERE vsv.set_id=? ORDER BY vsv.version_no ASC, vsv.id ASC`, id)
	if err != nil {
		return detail, err
	}
	versions := []VocabularySetVersion{}
	versionIndex := map[string]int{}
	for rows.Next() {
		var v VocabularySetVersion
		if err := rows.Scan(&v.ID, &v.SetID, &v.VersionNo, &v.SourceImportID, &v.SourceName,
			&v.SHA256, &v.Format, &v.SignCount, &v.SelectedSignCount, &v.DefaultRepetitions,
			&v.TotalAttempts, &v.CreatedAtMs); err != nil {
			rows.Close()
			return detail, err
		}
		v.Selections = []VocabularySetSelection{}
		versionIndex[v.ID] = len(versions)
		versions = append(versions, v)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return detail, err
	}
	rows.Close()
	selRows, err := s.db.QueryContext(ctx, `
		SELECT sel.version_id, sel.ordinal, sel.repetition_override
		FROM vocabulary_set_selections sel
		JOIN vocabulary_set_versions vsv ON vsv.id=sel.version_id
		WHERE vsv.set_id=? ORDER BY sel.version_id, sel.ordinal`, id)
	if err != nil {
		return detail, err
	}
	defer selRows.Close()
	for selRows.Next() {
		var versionID string
		var ordinal int
		var override sql.NullInt64
		if err := selRows.Scan(&versionID, &ordinal, &override); err != nil {
			return detail, err
		}
		idx, ok := versionIndex[versionID]
		if !ok {
			continue
		}
		sel := VocabularySetSelection{Ordinal: ordinal}
		if override.Valid {
			v := int(override.Int64)
			sel.RepetitionOverride = &v
		}
		versions[idx].Selections = append(versions[idx].Selections, sel)
	}
	if err := selRows.Err(); err != nil {
		return detail, err
	}
	detail.Versions = versions
	return detail, nil
}

func insertVocabularySelections(ctx context.Context, tx *sql.Tx, versionID string, selections []VocabularySetSelection) error {
	for _, sel := range selections {
		var override any
		if sel.RepetitionOverride != nil {
			override = *sel.RepetitionOverride
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_set_selections(id, version_id, ordinal, repetition_override) VALUES(?,?,?,?)`,
			ids.New("vsel"), versionID, sel.Ordinal, override); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) CreateVocabularySet(ctx context.Context, in VocabularySetCreateInput) (VocabularySetDetail, error) {
	var out VocabularySetDetail
	name, err := normalizeVocabularyName(in.Name)
	if err != nil {
		return out, err
	}
	if err := validateDefaultRepetitions(in.DefaultRepetitions); err != nil {
		return out, err
	}
	if err := validateClientRequestID(in.ClientRequestID); err != nil {
		return out, err
	}
	if in.ClientRequestID != "" {
		var existingID string
		err := s.db.QueryRowContext(ctx, `SELECT id FROM vocabulary_sets WHERE client_request_id=?`, in.ClientRequestID).Scan(&existingID)
		if err == nil {
			return s.GetVocabularySet(ctx, existingID)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return out, err
		}
	}
	createdID := ""
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if in.ClientRequestID != "" {
			var existingID string
			if err := tx.QueryRowContext(ctx, `SELECT id FROM vocabulary_sets WHERE client_request_id=?`, in.ClientRequestID).Scan(&existingID); err == nil {
				createdID = existingID
				return nil
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		importRows, err := loadVocabularyItems(ctx, tx, in.SourceImportID)
		if err != nil {
			return err
		}
		selections, selectedRows, err := normalizeSetSelections(importRows, in.Selections)
		if err != nil {
			return err
		}
		conflicts, err := vocabularyIdentityConflicts(ctx, tx, selectedRows, "")
		if err != nil {
			return err
		}
		if len(conflicts) > 0 {
			return &VocabularyIdentityConflictError{Conflicts: conflicts}
		}
		now := NowMs()
		setID := ids.New("vset")
		versionID := ids.New("vsv")
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_sets(id, name, created_at_ms, updated_at_ms, archived_at_ms, current_version_id, client_request_id)
			 VALUES(?,?,?,?,NULL,'',?)`,
			setID, name, now, now, in.ClientRequestID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_set_versions(id, set_id, version_no, source_import_id, default_repetitions, created_at_ms, client_request_id)
			 VALUES(?,?,1,?,?,?,'')`,
			versionID, setID, in.SourceImportID, in.DefaultRepetitions, now); err != nil {
			return err
		}
		if err := insertVocabularySelections(ctx, tx, versionID, selections); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE vocabulary_sets SET current_version_id=? WHERE id=?`, versionID, setID); err != nil {
			return err
		}
		createdID = setID
		return nil
	})
	if err != nil {
		return out, err
	}
	return s.GetVocabularySet(ctx, createdID)
}

func (s *Store) RenameVocabularySet(ctx context.Context, id, name string) (VocabularySet, error) {
	norm, err := normalizeVocabularyName(name)
	if err != nil {
		return VocabularySet{}, err
	}
	res, err := s.db.ExecContext(ctx, `UPDATE vocabulary_sets SET name=?, updated_at_ms=? WHERE id=?`, norm, NowMs(), id)
	if err != nil {
		return VocabularySet{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return VocabularySet{}, ErrNotFound
	}
	return s.getVocabularySetSummary(ctx, s.db, id)
}

func (s *Store) ArchiveVocabularySet(ctx context.Context, id string) (VocabularySet, error) {
	now := NowMs()
	res, err := s.db.ExecContext(ctx, `UPDATE vocabulary_sets
		SET archived_at_ms=COALESCE(archived_at_ms, ?),
		    updated_at_ms=CASE WHEN archived_at_ms IS NULL THEN ? ELSE updated_at_ms END
		WHERE id=?`, now, now, id)
	if err != nil {
		return VocabularySet{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return VocabularySet{}, ErrNotFound
	}
	return s.getVocabularySetSummary(ctx, s.db, id)
}

func (s *Store) DuplicateVocabularySet(ctx context.Context, sourceSetID, name, sourceVersionID, clientRequestID string) (VocabularySetDetail, error) {
	var out VocabularySetDetail
	norm, err := normalizeVocabularyName(name)
	if err != nil {
		return out, err
	}
	if err := validateClientRequestID(clientRequestID); err != nil {
		return out, err
	}
	if sourceVersionID == "" {
		return out, fmt.Errorf("%w: sourceVersionId is required", ErrInvalidVocabularyInput)
	}
	if clientRequestID != "" {
		var existingID string
		err := s.db.QueryRowContext(ctx, `SELECT id FROM vocabulary_sets WHERE client_request_id=?`, clientRequestID).Scan(&existingID)
		if err == nil {
			return s.GetVocabularySet(ctx, existingID)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return out, err
		}
	}
	createdID := ""
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if clientRequestID != "" {
			var existingID string
			if err := tx.QueryRowContext(ctx, `SELECT id FROM vocabulary_sets WHERE client_request_id=?`, clientRequestID).Scan(&existingID); err == nil {
				createdID = existingID
				return nil
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		var sourceImportID string
		var defaultRepetitions int
		err := tx.QueryRowContext(ctx,
			`SELECT source_import_id, default_repetitions FROM vocabulary_set_versions WHERE id=? AND set_id=?`,
			sourceVersionID, sourceSetID).Scan(&sourceImportID, &defaultRepetitions)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		selRows, err := tx.QueryContext(ctx,
			`SELECT ordinal, repetition_override FROM vocabulary_set_selections WHERE version_id=? ORDER BY ordinal`,
			sourceVersionID)
		if err != nil {
			return err
		}
		selections := []VocabularySetSelection{}
		for selRows.Next() {
			var ordinal int
			var override sql.NullInt64
			if err := selRows.Scan(&ordinal, &override); err != nil {
				selRows.Close()
				return err
			}
			sel := VocabularySetSelection{Ordinal: ordinal}
			if override.Valid {
				v := int(override.Int64)
				sel.RepetitionOverride = &v
			}
			selections = append(selections, sel)
		}
		if err := selRows.Err(); err != nil {
			selRows.Close()
			return err
		}
		selRows.Close()
		if len(selections) == 0 {
			return fmt.Errorf("%w: source version has no selections", ErrInvalidVocabularyInput)
		}
		importRows, err := loadVocabularyItems(ctx, tx, sourceImportID)
		if err != nil {
			return err
		}
		byOrdinal := make(map[int]VocabularyRow, len(importRows))
		for _, r := range importRows {
			byOrdinal[r.Ordinal] = r
		}
		selectedRows := make([]VocabularyRow, 0, len(selections))
		for _, sel := range selections {
			row, ok := byOrdinal[sel.Ordinal]
			if !ok {
				return fmt.Errorf("%w: source version ordinal %d does not exist in its source import", ErrInvalidVocabularyInput, sel.Ordinal)
			}
			selectedRows = append(selectedRows, row)
		}
		conflicts, err := vocabularyIdentityConflicts(ctx, tx, selectedRows, "")
		if err != nil {
			return err
		}
		if len(conflicts) > 0 {
			return &VocabularyIdentityConflictError{Conflicts: conflicts}
		}
		now := NowMs()
		newSetID := ids.New("vset")
		newVersionID := ids.New("vsv")
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_sets(id, name, created_at_ms, updated_at_ms, archived_at_ms, current_version_id, client_request_id)
			 VALUES(?,?,?,?,NULL,'',?)`,
			newSetID, norm, now, now, clientRequestID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_set_versions(id, set_id, version_no, source_import_id, default_repetitions, created_at_ms, client_request_id)
			 VALUES(?,?,1,?,?,?,'')`,
			newVersionID, newSetID, sourceImportID, defaultRepetitions, now); err != nil {
			return err
		}
		if err := insertVocabularySelections(ctx, tx, newVersionID, selections); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE vocabulary_sets SET current_version_id=? WHERE id=?`, newVersionID, newSetID); err != nil {
			return err
		}
		createdID = newSetID
		return nil
	})
	if err != nil {
		return out, err
	}
	return s.GetVocabularySet(ctx, createdID)
}

func (s *Store) CreateVocabularySetVersion(ctx context.Context, setID string, in VocabularySetVersionCreateInput) (VocabularySetDetail, error) {
	var out VocabularySetDetail
	if err := validateDefaultRepetitions(in.DefaultRepetitions); err != nil {
		return out, err
	}
	if err := validateClientRequestID(in.ClientRequestID); err != nil {
		return out, err
	}
	if strings.TrimSpace(in.ExpectedCurrentVersionID) == "" {
		return out, fmt.Errorf("%w: expectedCurrentVersionId is required", ErrInvalidVocabularyInput)
	}
	if in.ClientRequestID != "" {
		var existing string
		err := s.db.QueryRowContext(ctx,
			`SELECT id FROM vocabulary_set_versions WHERE set_id=? AND client_request_id=?`,
			setID, in.ClientRequestID).Scan(&existing)
		if err == nil {
			return s.GetVocabularySet(ctx, setID)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return out, err
		}
	}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if in.ClientRequestID != "" {
			var existing string
			if err := tx.QueryRowContext(ctx,
				`SELECT id FROM vocabulary_set_versions WHERE set_id=? AND client_request_id=?`,
				setID, in.ClientRequestID).Scan(&existing); err == nil {
				return nil
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		var archived sql.NullInt64
		var current string
		err := tx.QueryRowContext(ctx, `SELECT archived_at_ms, current_version_id FROM vocabulary_sets WHERE id=?`, setID).
			Scan(&archived, &current)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if archived.Valid {
			return ErrVocabularySetArchived
		}
		if current != in.ExpectedCurrentVersionID {
			return ErrVocabularySetVersionNotCurrent
		}
		importRows, err := loadVocabularyItems(ctx, tx, in.SourceImportID)
		if err != nil {
			return err
		}
		selections, selectedRows, err := normalizeSetSelections(importRows, in.Selections)
		if err != nil {
			return err
		}
		conflicts, err := vocabularyIdentityConflicts(ctx, tx, selectedRows, setID)
		if err != nil {
			return err
		}
		if len(conflicts) > 0 {
			return &VocabularyIdentityConflictError{Conflicts: conflicts}
		}
		var maxVersion int
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(version_no),0) FROM vocabulary_set_versions WHERE set_id=?`, setID).
			Scan(&maxVersion); err != nil {
			return err
		}
		now := NowMs()
		versionID := ids.New("vsv")
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_set_versions(id, set_id, version_no, source_import_id, default_repetitions, created_at_ms, client_request_id)
			 VALUES(?,?,?,?,?,?,?)`,
			versionID, setID, maxVersion+1, in.SourceImportID, in.DefaultRepetitions, now, in.ClientRequestID); err != nil {
			return err
		}
		if err := insertVocabularySelections(ctx, tx, versionID, selections); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE vocabulary_sets SET current_version_id=?, updated_at_ms=? WHERE id=?`, versionID, now, setID)
		return err
	})
	if err != nil {
		return out, err
	}
	return s.GetVocabularySet(ctx, setID)
}

// --- legacy migration seed -------------------------------------------------

func legacySetName(sourceName string) string {
	n := strings.TrimSpace(sourceName)
	if n == "" {
		n = "Vocabulary import"
	}
	runes := []rune(n)
	if len(runes) > 120 {
		runes = runes[:120]
	}
	return string(runes)
}

func legacySetID(importID string) string {
	tail := strings.TrimPrefix(importID, "imp_")
	return "vset_" + tail
}

func legacyVersionID(importID string) string {
	tail := strings.TrimPrefix(importID, "imp_")
	return "vsv_" + tail + "_v1"
}

// seedLegacyVocabularySets runs inside migration 10's transaction. It creates
// exactly one deterministic set/version per pre-existing import, seeds version
// defaults from global settings, and seeds selections/overrides only from a
// validated legacy activeConfig whose importId matches that import. It never
// updates existing imports, items, settings, sessions, labels, assets, exports
// or fabricates historical session origins.
func seedLegacyVocabularySets(tx *sql.Tx) error {
	ctx := context.Background()
	globalDefault := DefaultSettings().TargetRepetitions
	var active *CollectionConfig
	var rawSettings sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT value_json FROM settings WHERE key='settings'`).Scan(&rawSettings)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if rawSettings.Valid {
		var settings Settings
		if json.Unmarshal([]byte(rawSettings.String), &settings) == nil {
			if settings.TargetRepetitions >= 1 && settings.TargetRepetitions <= 20 {
				globalDefault = settings.TargetRepetitions
			}
			active = settings.ActiveConfig
		}
	}

	type legacyImport struct {
		id, sourceName string
		createdAtMs    int64
	}
	rows, err := tx.QueryContext(ctx, `SELECT id, source_name, created_at_ms FROM vocabulary_imports ORDER BY created_at_ms ASC, id ASC`)
	if err != nil {
		return err
	}
	imports := []legacyImport{}
	for rows.Next() {
		var imp legacyImport
		if err := rows.Scan(&imp.id, &imp.sourceName, &imp.createdAtMs); err != nil {
			rows.Close()
			return err
		}
		imports = append(imports, imp)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, imp := range imports {
		items, err := loadVocabularyItems(ctx, tx, imp.id)
		if err != nil {
			return err
		}
		allOrdinals := make([]int, 0, len(items))
		ordinalExists := make(map[int]bool, len(items))
		for _, item := range items {
			allOrdinals = append(allOrdinals, item.Ordinal)
			ordinalExists[item.Ordinal] = true
		}
		sort.Ints(allOrdinals)
		selected := append([]int(nil), allOrdinals...)
		overrides := map[int]int{}
		if active != nil && active.ImportID == imp.id {
			valid := true
			candidate := make([]int, 0, len(allOrdinals))
			if len(active.Ordinals) > 0 {
				seen := map[int]bool{}
				for _, o := range active.Ordinals {
					if o < 1 || !ordinalExists[o] || seen[o] {
						valid = false
						break
					}
					seen[o] = true
					candidate = append(candidate, o)
				}
			} else {
				candidate = append(candidate, allOrdinals...)
			}
			candidateOverrides := map[int]int{}
			if valid {
				for key, reps := range active.PerLabelReps {
					ordinal, perr := strconv.Atoi(strings.TrimSpace(key))
					if perr != nil || ordinal < 1 || !ordinalExists[ordinal] || reps < 1 || reps > 20 {
						valid = false
						break
					}
					candidateOverrides[ordinal] = reps
				}
			}
			if valid {
				selected = candidate
				overrides = candidateOverrides
			}
		}
		sort.Ints(selected)
		setID := legacySetID(imp.id)
		versionID := legacyVersionID(imp.id)
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_sets(id, name, created_at_ms, updated_at_ms, archived_at_ms, current_version_id, client_request_id)
			 VALUES(?,?,?,?,NULL,'','')`,
			setID, legacySetName(imp.sourceName), imp.createdAtMs, imp.createdAtMs); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_set_versions(id, set_id, version_no, source_import_id, default_repetitions, created_at_ms, client_request_id)
			 VALUES(?,?,1,?,?,?,'')`,
			versionID, setID, imp.id, globalDefault, imp.createdAtMs); err != nil {
			return err
		}
		tail := strings.TrimPrefix(imp.id, "imp_")
		for _, ordinal := range selected {
			var override any
			if reps, ok := overrides[ordinal]; ok {
				override = reps
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO vocabulary_set_selections(id, version_id, ordinal, repetition_override) VALUES(?,?,?,?)`,
				"vsel_"+tail+"_"+strconv.Itoa(ordinal), versionID, ordinal, override); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE vocabulary_sets SET current_version_id=? WHERE id=?`, versionID, setID); err != nil {
			return err
		}
	}
	return nil
}

// ParticipantCollectionHistory groups a participant's sessions by explicit
// set origin, while origin-less legacy sessions are grouped separately by
// their immutable import id. Legacy sessions are never guessed into a
// backfilled or mutable set.
func (s *Store) ParticipantCollectionHistory(ctx context.Context, participantID string) (ParticipantCollectionHistory, error) {
	out := ParticipantCollectionHistory{Sets: []ParticipantCollectionSet{}, LegacyImports: []ParticipantCollectionLegacyImport{}}
	var exists int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM participants WHERE id=?`, participantID).Scan(&exists); err != nil {
		return out, err
	}
	if exists == 0 {
		return out, ErrNotFound
	}
	setRows, err := s.db.QueryContext(ctx, `
		SELECT vs.id, vs.name, CASE WHEN vs.archived_at_ms IS NULL THEN 0 ELSE 1 END,
			COUNT(s.id), COALESCE(MAX(COALESCE(s.started_at_ms, s.created_at_ms)), 0)
		FROM sessions s
		JOIN session_vocabulary_origins svo ON svo.session_id=s.id
		JOIN vocabulary_sets vs ON vs.id=svo.vocabulary_set_id
		WHERE s.participant_id=?
		GROUP BY vs.id
		ORDER BY MAX(s.created_at_ms) DESC, vs.id ASC`, participantID)
	if err != nil {
		return out, err
	}
	for setRows.Next() {
		var item ParticipantCollectionSet
		var archived int
		var last sql.NullInt64
		if err := setRows.Scan(&item.SetID, &item.SetName, &archived, &item.SessionCount, &last); err != nil {
			setRows.Close()
			return out, err
		}
		item.Archived = archived != 0
		if last.Valid {
			v := last.Int64
			item.LastSessionAtMs = &v
		}
		out.Sets = append(out.Sets, item)
	}
	if err := setRows.Err(); err != nil {
		setRows.Close()
		return out, err
	}
	setRows.Close()
	legacyRows, err := s.db.QueryContext(ctx, `
		SELECT vi.id, vi.source_name, COUNT(s.id), COALESCE(MAX(COALESCE(s.started_at_ms, s.created_at_ms)), 0)
		FROM sessions s
		LEFT JOIN session_vocabulary_origins svo ON svo.session_id=s.id
		JOIN vocabulary_imports vi ON vi.id=s.vocabulary_import_id
		WHERE s.participant_id=? AND svo.session_id IS NULL
		GROUP BY vi.id
		ORDER BY MAX(s.created_at_ms) DESC, vi.id ASC`, participantID)
	if err != nil {
		return out, err
	}
	defer legacyRows.Close()
	for legacyRows.Next() {
		var item ParticipantCollectionLegacyImport
		var last sql.NullInt64
		if err := legacyRows.Scan(&item.ImportID, &item.SourceName, &item.SessionCount, &last); err != nil {
			return out, err
		}
		if last.Valid {
			v := last.Int64
			item.LastSessionAtMs = &v
		}
		out.LegacyImports = append(out.LegacyImports, item)
	}
	return out, rowsErr(legacyRows)
}

func rowsErr(rows *sql.Rows) error { return rows.Err() }
