package api

import (
	"net/http"
	"strconv"

	"nslcollector/internal/store"
)

func (s *Server) handleListVocabularySets(w http.ResponseWriter, r *http.Request) {
	includeArchived := false
	if raw := r.URL.Query().Get("includeArchived"); raw != "" {
		v, err := strconv.ParseBool(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", "includeArchived must be true or false", nil)
			return
		}
		includeArchived = v
	}
	sets, err := s.App.Store.ListVocabularySets(r.Context(), includeArchived)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sets": sets})
}

func (s *Server) handleCreateVocabularySet(w http.ResponseWriter, r *http.Request) {
	var in store.VocabularySetCreateInput
	if !decodeJSON(w, r, &in) {
		return
	}
	detail, err := s.App.Store.CreateVocabularySet(r.Context(), in)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("vocabulary", map[string]any{"action": "set_created", "setId": detail.Set.ID})
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handleGetVocabularySet(w http.ResponseWriter, r *http.Request) {
	detail, err := s.App.Store.GetVocabularySet(r.Context(), pathID(r, "setId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleRenameVocabularySet(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	renamed, err := s.App.Store.RenameVocabularySet(r.Context(), pathID(r, "setId"), in.Name)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("vocabulary", map[string]any{"action": "set_renamed", "setId": renamed.ID})
	writeJSON(w, http.StatusOK, renamed)
}

func (s *Server) handleArchiveVocabularySet(w http.ResponseWriter, r *http.Request) {
	archived, err := s.App.Store.ArchiveVocabularySet(r.Context(), pathID(r, "setId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("vocabulary", map[string]any{"action": "set_archived", "setId": archived.ID})
	writeJSON(w, http.StatusOK, archived)
}

func (s *Server) handleDuplicateVocabularySet(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name            string `json:"name"`
		SourceVersionID string `json:"sourceVersionId"`
		ClientRequestID string `json:"clientRequestId"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	detail, err := s.App.Store.DuplicateVocabularySet(r.Context(), pathID(r, "setId"), in.Name, in.SourceVersionID, in.ClientRequestID)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("vocabulary", map[string]any{"action": "set_duplicated", "setId": detail.Set.ID})
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handleCreateVocabularySetVersion(w http.ResponseWriter, r *http.Request) {
	var in store.VocabularySetVersionCreateInput
	if !decodeJSON(w, r, &in) {
		return
	}
	detail, err := s.App.Store.CreateVocabularySetVersion(r.Context(), pathID(r, "setId"), in)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("vocabulary", map[string]any{"action": "set_version_created", "setId": detail.Set.ID, "versionId": detail.Set.CurrentVersionID})
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handleParticipantCollectionHistory(w http.ResponseWriter, r *http.Request) {
	history, err := s.App.Store.ParticipantCollectionHistory(r.Context(), pathID(r, "participantId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, history)
}
