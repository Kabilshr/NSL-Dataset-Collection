package api

import (
	"fmt"
	"io"
	"net/http"
	"strings"

	"nslcollector/internal/store"
	"nslcollector/internal/vocab"
)

const maxUpload = 8 << 20

func (s *Server) handleVocabularyPreview(w http.ResponseWriter, r *http.Request) {
	file, name, ok := readUpload(w, r)
	if !ok {
		return
	}
	preview, err := vocab.Parse(name, file)
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
		return
	}
	targetSetID := ""
	if r.MultipartForm != nil {
		if vals := r.MultipartForm.Value["targetSetId"]; len(vals) > 0 {
			targetSetID = strings.TrimSpace(vals[0])
		}
	}
	if targetSetID != "" {
		if _, err := s.App.Store.GetVocabularySet(r.Context(), targetSetID); err != nil {
			if err == store.ErrNotFound {
				writeError(w, http.StatusBadRequest, "bad_request", "targetSetId does not identify an existing vocabulary set", nil)
			} else {
				mapStoreError(w, err)
			}
			return
		}
	}
	conflicts, err := s.App.Store.VocabularyIdentityConflicts(r.Context(), preview.Rows, targetSetID)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	for _, c := range conflicts {
		row := 1
		for _, r := range preview.Rows {
			if strings.TrimSpace(r.SignID) == strings.TrimSpace(c.SignID) {
				row = r.Ordinal + 1
				break
			}
		}
		message := fmt.Sprintf(
			"sign ID %q conflicts with vocabulary set %q: existing labels %q/%q, new labels %q/%q",
			c.SignID, c.SetName, c.ExistingLabelNe, c.ExistingLabelEn, c.NewLabelNe, c.NewLabelEn,
		)
		if c.SetID == "" && c.SetName == "" {
			message = fmt.Sprintf(
				"sign ID %q has inconsistent labels within this selection: existing labels %q/%q, new labels %q/%q",
				c.SignID, c.ExistingLabelNe, c.ExistingLabelEn, c.NewLabelNe, c.NewLabelEn,
			)
		}
		preview.Issues = append(preview.Issues, store.VocabularyIssue{
			Row:      row,
			Field:    "signId",
			Message:  message,
			Severity: "error",
		})
		preview.Valid = false
	}
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) handleImportVocabulary(w http.ResponseWriter, r *http.Request) {
	file, name, ok := readUpload(w, r)
	if !ok {
		return
	}
	preview, err := vocab.Parse(name, file)
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
		return
	}
	if !preview.Valid {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":   map[string]any{"code": "bad_request", "message": "vocabulary has validation errors"},
			"preview": preview,
		})
		return
	}
	imp, err := s.App.Store.SaveVocabularyImport(r.Context(), name, preview.SHA256, preview.Format, preview.Rows)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	imp.Rows = preview.Rows
	writeJSON(w, http.StatusCreated, imp)
}

func readUpload(w http.ResponseWriter, r *http.Request) ([]byte, string, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, maxUpload+1024)
	if err := r.ParseMultipartForm(maxUpload); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "expected multipart file upload: "+err.Error(), nil)
		return nil, "", false
	}
	f, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "missing file field", nil)
		return nil, "", false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxUpload+1))
	if err != nil || int64(len(data)) > maxUpload {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large", "vocabulary file exceeds 8 MiB", nil)
		return nil, "", false
	}
	name := header.Filename
	if strings.TrimSpace(name) == "" {
		name = "vocabulary.csv"
	}
	return data, name, true
}

func (s *Server) handleListImports(w http.ResponseWriter, r *http.Request) {
	imports, err := s.App.Store.ListVocabularyImports(r.Context())
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"imports": imports})
}

func (s *Server) handleGetImport(w http.ResponseWriter, r *http.Request) {
	imp, err := s.App.Store.GetVocabularyImport(r.Context(), pathID(r, "importId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, imp)
}

func (s *Server) handleListParticipants(w http.ResponseWriter, r *http.Request) {
	ps, err := s.App.Store.ListParticipants(r.Context())
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"participants": ps})
}

func (s *Server) handleCreateParticipant(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Code string `json:"code"`
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	p, err := s.App.Store.CreateParticipant(r.Context(), strings.TrimSpace(in.Code), strings.TrimSpace(in.Name))
	if err != nil {
		writeError(w, http.StatusConflict, "conflict", err.Error(), nil)
		return
	}
	s.App.Bus.Publish("participants", map[string]any{"action": "created", "id": p.ID})
	writeJSON(w, http.StatusCreated, p)
}

func (s *Server) handleListConsents(w http.ResponseWriter, r *http.Request) {
	cs, err := s.App.Store.ListConsents(r.Context(), pathID(r, "participantId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"consents": cs})
}

func (s *Server) handleCreateConsent(w http.ResponseWriter, r *http.Request) {
	pid := pathID(r, "participantId")
	var in store.ConsentInput
	if !decodeJSON(w, r, &in) {
		return
	}
	if strings.TrimSpace(in.Version) == "" {
		writeError(w, http.StatusBadRequest, "bad_request", "consent version is required", nil)
		return
	}
	if !in.ScopeTraining {
		writeError(w, http.StatusBadRequest, "bad_request", "training consent is required to collect sessions", nil)
		return
	}
	c, err := s.App.Store.CreateConsent(r.Context(), pid, in)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, c)
}

func (s *Server) handleRevokeConsent(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Reason string `json:"reason"`
	}
	if r.ContentLength > 0 && !decodeJSON(w, r, &in) {
		return
	}
	thumbnailConsentMu.Lock()
	defer thumbnailConsentMu.Unlock()
	c, err := s.App.Store.RevokeConsent(r.Context(), pathID(r, "consentId"), in.Reason)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", err.Error(), nil)
		return
	}
	if !s.thumbnailRetentionAllowed(r.Context(), c.ParticipantID) {
		if err := s.purgeParticipantThumbnails(r.Context(), c.ParticipantID); err != nil {
			s.Log.Warn("thumbnail withdrawal cleanup incomplete", "err", err)
		}
	}
	writeJSON(w, http.StatusOK, c)
}
