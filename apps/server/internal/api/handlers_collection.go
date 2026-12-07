package api

import (
	"net/http"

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
	if len(in.ClientRequestID) < 8 {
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
		ClientRequestID string             `json:"clientRequestId"`
		ParticipantID   string             `json:"participantId"`
		ParticipantName string             `json:"participantName"`
		Permissions     store.ConsentInput `json:"permissions"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	detail, participant, err := s.App.Store.StartCollection(r.Context(), store.CollectionStartInput{
		ClientRequestID: in.ClientRequestID,
		ParticipantID:   in.ParticipantID,
		ParticipantName: in.ParticipantName,
		Permissions:     in.Permissions,
	})
	if err != nil {
		msg := err.Error()
		switch msg {
		case "no active collection configuration", "active configuration selects no vocabulary rows":
			writeError(w, http.StatusConflict, "state_invalid", msg, nil)
		case "operator must confirm external training consent":
			writeError(w, http.StatusBadRequest, "consent_required", msg, nil)
		default:
			if len(msg) > 7 && msg[:7] == "unknown" {
				writeError(w, http.StatusBadRequest, "bad_request", msg, nil)
				return
			}
			writeError(w, http.StatusBadRequest, "bad_request", msg, nil)
		}
		return
	}
	detail.IngestToken = s.tokenFor(detail.ID)
	s.App.Bus.Publish("session", map[string]any{"sessionId": detail.ID, "state": "draft", "participant": participant.Code})
	writeJSON(w, http.StatusCreated, map[string]any{"session": detail, "participant": participant})
}
