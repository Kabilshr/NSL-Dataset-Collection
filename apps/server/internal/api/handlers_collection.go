package api

import (
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"nslcollector/internal/store"
)

// reserveID is the idempotent first step of the Collect form: it allocates the
// participant ID the administrator will write on the external consent form.
func (s *Server) handleReserveParticipant(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ClientRequestID string `json:"clientRequestId"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if utf8.RuneCountInString(in.ClientRequestID) < 8 {
		writeError(w, http.StatusBadRequest, "bad_request", "clientRequestId is required", nil)
		return
	}
	p, existing, err := s.App.Store.ReserveParticipant(r.Context(), in.ClientRequestID)
	if err != nil {
		writeError(w, http.StatusConflict, "conflict", err.Error(), nil)
		return
	}
	if existing {
		writeJSON(w, http.StatusOK, p)
		return
	}
	s.App.Bus.Publish("participants", map[string]any{"action": "reserved", "id": p.ID})
	writeJSON(w, http.StatusCreated, p)
}

func (s *Server) handleGetCollectionConfig(w http.ResponseWriter, r *http.Request) {
	if _, _, aerr := s.App.Store.EnsureActiveConfig(r.Context()); aerr != nil && aerr != store.ErrNotFound {
		mapStoreError(w, aerr)
		return
	}
	cfg, err := s.App.Store.CollectionConfig(r.Context())
	if err != nil {
		if err == store.ErrNotFound {
			writeJSON(w, http.StatusOK, map[string]any{"configured": false})
			return
		}
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"configured": true, "config": cfg})
}

func (s *Server) handlePutCollectionConfig(w http.ResponseWriter, r *http.Request) {
	var in store.CollectionConfig
	if !decodeJSON(w, r, &in) {
		return
	}
	saved, err := s.App.Store.SaveCollectionConfig(r.Context(), in)
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
		return
	}
	s.App.Bus.Publish("config", map[string]any{"action": "updated"})
	writeJSON(w, http.StatusOK, map[string]any{"configured": true, "config": saved})
}

// handleStartCollection performs the whole operator action in one call:
// participant resolution, external-consent attestation and session creation.
func (s *Server) handleStartCollection(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ClientRequestID        string             `json:"clientRequestId"`
		ParticipantID          string             `json:"participantId"`
		ParticipantName        string             `json:"participantName"`
		VocabularySetVersionID string             `json:"vocabularySetVersionId"`
		Permissions            store.ConsentInput `json:"permissions"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if utf8.RuneCountInString(in.ClientRequestID) < 8 {
		writeError(w, http.StatusBadRequest, "bad_request", "clientRequestId must be at least 8 characters", nil)
		return
	}
	if strings.TrimSpace(in.Permissions.Version) == "" {
		writeError(w, http.StatusBadRequest, "bad_request", "consent version is required", nil)
		return
	}
	detail, participant, err := s.App.Store.StartCollection(r.Context(), store.CollectionStartInput{
		ClientRequestID:        in.ClientRequestID,
		ParticipantID:          in.ParticipantID,
		ParticipantName:        in.ParticipantName,
		VocabularySetVersionID: in.VocabularySetVersionID,
		Permissions:            in.Permissions,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrVocabularySetArchived):
			writeError(w, http.StatusConflict, "vocabulary_set_archived", "the selected vocabulary set is archived; choose an active set", nil)
		case errors.Is(err, store.ErrVocabularySetVersionNotCurrent):
			writeError(w, http.StatusConflict, "vocabulary_set_version_not_current", "the selected vocabulary set version is no longer current; refresh the set selector", nil)
		case errors.Is(err, store.ErrVocabularySetVersionNotFound):
			writeError(w, http.StatusBadRequest, "bad_request", "selected vocabulary set version was not found", nil)
		default:
			msg := err.Error()
			switch {
			case msg == "no active collection configuration" || msg == "active configuration selects no vocabulary rows" ||
				msg == "selected vocabulary set version selects no vocabulary rows":
				writeError(w, http.StatusConflict, "state_invalid", msg, nil)
			case msg == "operator must confirm external training consent":
				writeError(w, http.StatusBadRequest, "consent_required", msg, nil)
			case strings.HasPrefix(msg, "unknown"):
				writeError(w, http.StatusBadRequest, "bad_request", msg, nil)
			default:
				writeError(w, http.StatusBadRequest, "bad_request", msg, nil)
			}
		}
		return
	}
	detail.IngestToken = s.tokenFor(detail.ID)
	s.App.Bus.Publish("session", map[string]any{"sessionId": detail.ID, "state": "draft", "participant": participant.Code})
	writeJSON(w, http.StatusCreated, map[string]any{"session": detail, "participant": participant})
}
