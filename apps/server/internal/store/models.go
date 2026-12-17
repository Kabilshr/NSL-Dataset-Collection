package store

// Wire-shaped models. JSON tags mirror packages/contracts/src/types.ts.

type Settings struct {
	DefaultVolumeID   string            `json:"defaultVolumeId,omitempty"`
	TargetRepetitions int               `json:"targetRepetitions"`
	AutoProvisional   bool              `json:"autoProvisional"`
	RecordingProfile  RecordingProfile  `json:"recordingProfile"`
	RetentionDays     int               `json:"retentionDays,omitempty"`
	ContactEmail      string            `json:"contactEmail,omitempty"`
	ActiveConfig      *CollectionConfig `json:"activeConfig,omitempty"`
}

type RecordingProfile struct {
	Width              int    `json:"width"`
	Height             int    `json:"height"`
	FPS                int    `json:"fps"`
	VideoBitsPerSecond int    `json:"videoBitsPerSecond"`
	Container          string `json:"container,omitempty"`
	MimeType           string `json:"mimeType,omitempty"`
}

func DefaultSettings() Settings {
	return Settings{
		TargetRepetitions: 2,
		AutoProvisional:   true,
		RecordingProfile: RecordingProfile{
			Width: 1280, Height: 720, FPS: 30, VideoBitsPerSecond: 2500000,
		},
	}
}

type Volume struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	RootPath      string `json:"rootPath"`
	Mode          string `json:"mode"`
	Writable      bool   `json:"writable"`
	FreeBytes     int64  `json:"freeBytes"`
	LowSpace      bool   `json:"lowSpace"`
	LastCheckedMs int64  `json:"lastCheckedMs"`
}

type VocabularyRow struct {
	Ordinal     int    `json:"ordinal"`
	SignID      string `json:"signId"`
	LabelNe     string `json:"labelNe"`
	LabelEn     string `json:"labelEn,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Repetitions int    `json:"repetitions,omitempty"`
}

type VocabularyIssue struct {
	Row      int    `json:"row"`
	Field    string `json:"field"`
	Message  string `json:"message"`
	Severity string `json:"severity"`
}

type VocabularyPreview struct {
	Format string            `json:"format"`
	SHA256 string            `json:"sha256"`
	Rows   []VocabularyRow   `json:"rows"`
	Issues []VocabularyIssue `json:"issues"`
	Valid  bool              `json:"valid"`
}

type VocabularyImport struct {
	ID          string          `json:"id"`
	SourceName  string          `json:"sourceName"`
	SHA256      string          `json:"sha256"`
	Format      string          `json:"format"`
	RowCount    int             `json:"rowCount"`
	CreatedAtMs int64           `json:"createdAtMs"`
	Rows        []VocabularyRow `json:"rows,omitempty"`
}

type VocabularySetSelection struct {
	Ordinal            int  `json:"ordinal"`
	RepetitionOverride *int `json:"repetitionOverride,omitempty"`
}

type VocabularySet struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	CreatedAtMs        int64  `json:"createdAtMs"`
	UpdatedAtMs        int64  `json:"updatedAtMs"`
	ArchivedAtMs       *int64 `json:"archivedAtMs,omitempty"`
	CurrentVersionID   string `json:"currentVersionId"`
	VersionNo          int    `json:"versionNo"`
	SourceImportID     string `json:"sourceImportId"`
	SourceName         string `json:"sourceName"`
	SHA256             string `json:"sha256"`
	Format             string `json:"format"`
	SignCount          int    `json:"signCount"`
	SelectedSignCount  int    `json:"selectedSignCount"`
	DefaultRepetitions int    `json:"defaultRepetitions"`
	TotalAttempts      int    `json:"totalAttempts"`
}

type VocabularySetVersion struct {
	ID                 string                   `json:"id"`
	SetID              string                   `json:"setId"`
	VersionNo          int                      `json:"versionNo"`
	SourceImportID     string                   `json:"sourceImportId"`
	SourceName         string                   `json:"sourceName"`
	SHA256             string                   `json:"sha256"`
	Format             string                   `json:"format"`
	SignCount          int                      `json:"signCount"`
	SelectedSignCount  int                      `json:"selectedSignCount"`
	DefaultRepetitions int                      `json:"defaultRepetitions"`
	TotalAttempts      int                      `json:"totalAttempts"`
	CreatedAtMs        int64                    `json:"createdAtMs"`
	Selections         []VocabularySetSelection `json:"selections"`
}

type VocabularySetDetail struct {
	Set      VocabularySet          `json:"set"`
	Versions []VocabularySetVersion `json:"versions"`
}

type VocabularySetCreateInput struct {
	Name               string                   `json:"name"`
	SourceImportID     string                   `json:"sourceImportId"`
	DefaultRepetitions int                      `json:"defaultRepetitions"`
	Selections         []VocabularySetSelection `json:"selections"`
	ClientRequestID    string                   `json:"clientRequestId"`
}

type VocabularySetVersionCreateInput struct {
	ExpectedCurrentVersionID string                   `json:"expectedCurrentVersionId"`
	SourceImportID           string                   `json:"sourceImportId"`
	DefaultRepetitions       int                      `json:"defaultRepetitions"`
	Selections               []VocabularySetSelection `json:"selections"`
	ClientRequestID          string                   `json:"clientRequestId"`
}

type VocabularySessionOrigin struct {
	Kind                   string `json:"kind"`
	VocabularySetID        string `json:"vocabularySetId,omitempty"`
	VocabularySetName      string `json:"vocabularySetName,omitempty"`
	VocabularySetVersionID string `json:"vocabularySetVersionId,omitempty"`
	VocabularySetVersion   int    `json:"vocabularySetVersion,omitempty"`
	VocabularyImportID     string `json:"vocabularyImportId,omitempty"`
	VocabularySourceName   string `json:"vocabularySourceName,omitempty"`
	ImportCreatedAtMs      *int64 `json:"importCreatedAtMs,omitempty"`
	SnapshotLabelCount     int    `json:"snapshotLabelCount"`
}

type ParticipantCollectionSet struct {
	SetID           string `json:"setId"`
	SetName         string `json:"setName"`
	Archived        bool   `json:"archived,omitempty"`
	SessionCount    int    `json:"sessionCount"`
	LastSessionAtMs *int64 `json:"lastSessionAtMs,omitempty"`
}

type ParticipantCollectionLegacyImport struct {
	ImportID        string `json:"importId"`
	SourceName      string `json:"sourceName"`
	SessionCount    int    `json:"sessionCount"`
	LastSessionAtMs *int64 `json:"lastSessionAtMs,omitempty"`
}

type ParticipantCollectionHistory struct {
	Sets          []ParticipantCollectionSet          `json:"sets"`
	LegacyImports []ParticipantCollectionLegacyImport `json:"legacyImports"`
}

type VocabularyIdentityConflict struct {
	SetID           string `json:"setId"`
	SetName         string `json:"setName"`
	VersionNo       int    `json:"versionNo"`
	SignID          string `json:"signId"`
	ExistingLabelNe string `json:"existingLabelNe"`
	ExistingLabelEn string `json:"existingLabelEn"`
	NewLabelNe      string `json:"newLabelNe"`
	NewLabelEn      string `json:"newLabelEn"`
}

type Participant struct {
	ID            string   `json:"id"`
	Code          string   `json:"code"`
	Name          string   `json:"name,omitempty"`
	CreatedAtMs   int64    `json:"createdAtMs"`
	ActiveConsent *Consent `json:"activeConsent,omitempty"`
}

// CollectionConfig is the persisted "configure once" state.
type CollectionConfig struct {
	ImportID     string         `json:"importId"`
	Ordinals     []int          `json:"ordinals"`
	PerLabelReps map[string]int `json:"perLabelReps,omitempty"`
}

type Consent struct {
	ID               string `json:"id"`
	ParticipantID    string `json:"participantId"`
	Version          string `json:"version"`
	GrantedAtMs      int64  `json:"grantedAtMs"`
	RevokedAtMs      *int64 `json:"revokedAtMs,omitempty"`
	RevokeReason     string `json:"revokeReason,omitempty"`
	ScopeTraining    bool   `json:"scopeTraining"`
	ScopeRetention   bool   `json:"scopeRetention"`
	ScopeSharing     bool   `json:"scopeSharing"`
	RetentionUntilMs *int64 `json:"retentionUntilMs,omitempty"`
	DocumentSHA256   string `json:"documentSha256,omitempty"`
}

type ConsentInput struct {
	Version          string `json:"version"`
	ScopeTraining    bool   `json:"scopeTraining"`
	ScopeRetention   bool   `json:"scopeRetention"`
	ScopeSharing     bool   `json:"scopeSharing"`
	RetentionUntilMs *int64 `json:"retentionUntilMs"`
	DocumentSHA256   string `json:"documentSha256"`
}

type Session struct {
	ID                 string                   `json:"id"`
	ParticipantID      string                   `json:"participantId"`
	ParticipantCode    string                   `json:"participantCode,omitempty"`
	VocabularyImportID string                   `json:"vocabularyImportId,omitempty"`
	VocabularyOrigin   *VocabularySessionOrigin `json:"vocabularyOrigin,omitempty"`
	VolumeID           string                   `json:"volumeId,omitempty"`
	State              string                   `json:"state"`
	TargetRepetitions  int                      `json:"targetRepetitions"`
	CreatedAtMs        int64                    `json:"createdAtMs"`
	StartedAtMs        *int64                   `json:"startedAtMs,omitempty"`
	EndedAtMs          *int64                   `json:"endedAtMs,omitempty"`
	LastSeq            int                      `json:"lastSeq"`
	LastEventSeq       int                      `json:"lastEventSeq"`
	DurationMs         *int64                   `json:"durationMs,omitempty"`
	Profile            RecordingProfile         `json:"profile"`
	Notes              string                   `json:"notes,omitempty"`
	FailureReason      string                   `json:"failureReason,omitempty"`
	IngestTokenHash    string                   `json:"-"`
}

type SessionLabel struct {
	Ordinal              int    `json:"ordinal"`
	SignID               string `json:"signId"`
	LabelNe              string `json:"labelNe"`
	LabelEn              string `json:"labelEn,omitempty"`
	Kind                 string `json:"kind,omitempty"`
	Repetitions          int    `json:"repetitions"`
	CompletedRepetitions int    `json:"completedRepetitions"`
}

type SessionDetail struct {
	Session
	Labels      []SessionLabel `json:"labels"`
	IngestToken string         `json:"ingestToken,omitempty"`
	Consent     *Consent       `json:"consent,omitempty"`
	Counts      struct {
		Samples  int `json:"samples"`
		Reviewed int `json:"reviewed"`
		Chunks   int `json:"chunks"`
	} `json:"counts"`
}

type Chunk struct {
	Seq              int    `json:"seq"`
	RelPath          string `json:"relpath"`
	Bytes            int64  `json:"bytes"`
	SHA256           string `json:"sha256"`
	ClientMediaMs    int64  `json:"mediaMs"`
	ClientWallMs     int64  `json:"wallMs"`
	ServerReceivedMs int64  `json:"serverReceivedMs"`
}

type ChunkAck struct {
	Seq        int    `json:"seq"`
	SHA256     string `json:"sha256"`
	Bytes      int64  `json:"bytes"`
	Durable    bool   `json:"durable"`
	Duplicate  bool   `json:"duplicate"`
	StoredAtMs int64  `json:"storedAtMs"`
}

type Event struct {
	ID               string `json:"id,omitempty"`
	SessionID        string `json:"-"`
	Seq              int    `json:"seq"`
	ClientEventID    string `json:"clientEventId"`
	Type             string `json:"type"`
	LabelOrdinal     *int   `json:"labelOrdinal,omitempty"`
	RepetitionIndex  *int   `json:"repetitionIndex,omitempty"`
	ClientMediaMs    *int64 `json:"mediaMs,omitempty"`
	ClientWallMs     int64  `json:"wallMs"`
	ServerReceivedMs int64  `json:"serverReceivedMs"`
	Payload          any    `json:"payload,omitempty"`
}

type Timeline struct {
	SessionID string    `json:"sessionId"`
	Events    []Event   `json:"events"`
	Chunks    []Chunk   `json:"chunks"`
	ClockFit  *ClockFit `json:"clockFit,omitempty"`
}

type ClockFit struct {
	OffsetMs   float64 `json:"offsetMs"`
	ResidualMs float64 `json:"residualMs"`
	Samples    int     `json:"samples"`
}

type Sample struct {
	ID               string   `json:"id"`
	SessionID        string   `json:"sessionId"`
	LabelOrdinal     int      `json:"labelOrdinal"`
	SignID           string   `json:"signId"`
	LabelNe          string   `json:"labelNe"`
	RepetitionIndex  int      `json:"repetitionIndex"`
	State            string   `json:"state"`
	StartMs          *int64   `json:"startMs,omitempty"`
	EndMs            *int64   `json:"endMs,omitempty"`
	StartSource      string   `json:"startSource,omitempty"`
	EndSource        string   `json:"endSource,omitempty"`
	Confidence       *float64 `json:"confidence,omitempty"`
	UncertaintyMs    *int64   `json:"uncertaintyMs,omitempty"`
	NegativeClass    string   `json:"negativeClass,omitempty"`
	Note             string   `json:"note,omitempty"`
	CorrectedLabel   string   `json:"correctedLabel,omitempty"`
	ExpectedLabelEn  string   `json:"expectedLabelEn,omitempty"`
	EditSource       string   `json:"editSource,omitempty"`
	AlgorithmVersion string   `json:"algorithmVersion,omitempty"`
	AutoStartMs      *int64   `json:"autoStartMs,omitempty"`
	AutoEndMs        *int64   `json:"autoEndMs,omitempty"`
	AttemptStartMs   *int64   `json:"attemptStartMs,omitempty"`
	AttemptEndMs     *int64   `json:"attemptEndMs,omitempty"`

	// Derived, read-only constraints for the review editor. Empty means no
	// trustworthy window exists and positive boundary changes/approval must be
	// refused.
	EditWindowStartMs *int64 `json:"editWindowStartMs,omitempty"`
	EditWindowEndMs   *int64 `json:"editWindowEndMs,omitempty"`
	EditWindowSource  string `json:"editWindowSource,omitempty"`

	// AnchorEventID is internal provenance used for window derivation; it is
	// not part of the public sample payload (GetSample exposes it via Provenance).
	AnchorEventID string `json:"-"`

	ProcessingState  string `json:"processingState,omitempty"`
	EffectiveSignID  string `json:"effectiveSignId,omitempty"`
	EffectiveLabelNe string `json:"effectiveLabelNe,omitempty"`
	EffectiveLabelEn string `json:"effectiveLabelEn,omitempty"`
	Version          int    `json:"version"`
	CreatedAtMs      int64  `json:"createdAtMs"`
	UpdatedAtMs      int64  `json:"updatedAtMs"`
}

type SampleVersion struct {
	SampleID      string   `json:"sampleId"`
	Version       int      `json:"version"`
	StartMs       *int64   `json:"startMs,omitempty"`
	EndMs         *int64   `json:"endMs,omitempty"`
	State         string   `json:"state"`
	NegativeClass string   `json:"negativeClass,omitempty"`
	Note          string   `json:"note,omitempty"`
	Source        string   `json:"source,omitempty"`
	Confidence    *float64 `json:"confidence,omitempty"`
	CreatedAtMs   int64    `json:"createdAtMs"`
}

type SampleDetail struct {
	Sample
	Note            string          `json:"note,omitempty"`
	FeaturesPath    string          `json:"featuresPath,omitempty"`
	FeaturesVersion string          `json:"featuresVersion,omitempty"`
	Model           string          `json:"model,omitempty"`
	ClipPath        string          `json:"clipPath,omitempty"`
	Provenance      map[string]any  `json:"provenance,omitempty"`
	Versions        []SampleVersion `json:"versions"`
}

type SampleUpdate struct {
	ExpectedVersion int     `json:"expectedVersion"`
	StartMs         *int64  `json:"startMs"`
	EndMs           *int64  `json:"endMs"`
	State           *string `json:"state"`
	NegativeClass   *string `json:"negativeClass"`
	Note            *string `json:"note"`
	CorrectedLabel  *string `json:"correctedLabel"`

	// internalProvenance overrides automatic provenance decisions (used by
	// Reset to record 'automatic'). Not exposed via JSON.
	internalProvenance string `json:"-"`
}

type Job struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	PayloadJSON string `json:"-"`
	UniqueKey   string `json:"-"`
	State       string `json:"state"`
	Attempts    int    `json:"attempts"`
	MaxAttempts int    `json:"maxAttempts"`
	RunAfterMs  int64  `json:"runAfterMs"`
	LastError   string `json:"lastError,omitempty"`
	CreatedAtMs int64  `json:"createdAtMs"`
	UpdatedAtMs int64  `json:"updatedAtMs"`
}

type ExportFilters struct {
	Format                  string   `json:"format,omitempty"` // videos | landmarks | both
	IncludeNegatives        bool     `json:"includeNegatives,omitempty"`
	GroupNegativesAsUnknown bool     `json:"groupNegativesAsUnknown,omitempty"`
	ParticipantIDs          []string `json:"participantIds,omitempty"`
	SessionIDs              []string `json:"sessionIds,omitempty"`
	VocabularySetIDs        []string `json:"vocabularySetIds,omitempty"`
	IncludeStates           []string `json:"includeStates,omitempty"`
	FromMs                  *int64   `json:"fromMs,omitempty"`
	ToMs                    *int64   `json:"toMs,omitempty"`
	RequireTrainingConsent  *bool    `json:"requireTrainingConsent,omitempty"`
	RequireRetentionConsent *bool    `json:"requireRetentionConsent,omitempty"`
}

type Export struct {
	ID             string        `json:"id"`
	Name           string        `json:"name"`
	State          string        `json:"state"`
	VolumeID       string        `json:"volumeId,omitempty"`
	RelPath        string        `json:"relpath,omitempty"`
	Filters        ExportFilters `json:"-"`
	SampleCount    int           `json:"sampleCount"`
	ExcludedCount  int           `json:"excludedCount"`
	ManifestSHA256 string        `json:"manifestSha256,omitempty"`
	LastError      string        `json:"lastError,omitempty"`
	CreatedAtMs    int64         `json:"createdAtMs"`
	CompletedAtMs  *int64        `json:"completedAtMs,omitempty"`
}

type ManifestClip struct {
	TrainingLabel     string `json:"trainingLabel,omitempty"`
	SampleID          string `json:"sampleId"`
	ExpectedSignID    string `json:"expectedSignId,omitempty"`
	EffectiveSignID   string `json:"effectiveSignId,omitempty"`
	EffectiveLabelNe  string `json:"effectiveLabelNe,omitempty"`
	EffectiveLabelEn  string `json:"effectiveLabelEn,omitempty"`
	AnnotationVersion int    `json:"annotationVersion,omitempty"`
	LandmarkPath      string `json:"landmarkPath,omitempty"`
	LandmarkFrames    int    `json:"landmarkFrames,omitempty"`
	LandmarkSHA256    string `json:"landmarkSha256,omitempty"`
	ProcessingState   string `json:"processingState,omitempty"`
	ParticipantCode   string `json:"participantCode"`
	SignID            string `json:"signId"`
	LabelNe           string `json:"labelNe"`
	LabelEn           string `json:"labelEn,omitempty"`
	RepetitionIndex   int    `json:"repetitionIndex"`
	NegativeClass     string `json:"negativeClass,omitempty"`
	StartMs           int64  `json:"startMs"`
	EndMs             int64  `json:"endMs"`
	RelPath           string `json:"relpath"`
	SHA256            string `json:"sha256"`
}

type Manifest struct {
	DatasetID     string         `json:"datasetId"`
	FormatVersion string         `json:"formatVersion"`
	CreatedAtMs   int64          `json:"createdAtMs"`
	Filters       ExportFilters  `json:"filters,omitempty"`
	Clips         []ManifestClip `json:"clips"`
	Excluded      []struct {
		SampleID string `json:"sampleId"`
		Reason   string `json:"reason"`
	} `json:"excluded,omitempty"`
}

type Stats struct {
	Participants int            `json:"participants"`
	Sessions     map[string]int `json:"sessions"`
	Samples      map[string]int `json:"samples"`
	Labels       struct {
		Total                   int `json:"total"`
		WithReviewedRepetitions int `json:"withReviewedRepetitions"`
	} `json:"labels"`
	Storage struct {
		UsedBytes int64 `json:"usedBytes"`
		FreeBytes int64 `json:"freeBytes"`
	} `json:"storage"`
}
