package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/client"
	"reel/internal/composition"
	"reel/internal/media"
	"reel/internal/storage"
	"reel/internal/story"
	"reel/internal/temporal/activities"
	"reel/internal/temporal/workflows"
)

// JobService abstracts workflow orchestration for HTTP handlers.
type JobService interface {
	StartVideoJob(ctx context.Context, input workflows.VideoJobInput) error
	GetJobStatus(ctx context.Context, jobID string) (*media.JobStatus, error)
	CancelJob(ctx context.Context, jobID string) error
	ConfirmTimeline(ctx context.Context, jobID string, selections []activities.ManualTimelineSelection) error
	StartReRender(ctx context.Context, input workflows.ReRenderInput) (string, error)
}

// TemporalJobService implements JobService using the Temporal Go SDK.
type TemporalJobService struct {
	client    client.Client
	taskQueue string
}

// NewTemporalJobService creates a Temporal-backed JobService.
func NewTemporalJobService(c client.Client, taskQueue string) *TemporalJobService {
	return &TemporalJobService{client: c, taskQueue: taskQueue}
}

func (s *TemporalJobService) StartVideoJob(ctx context.Context, input workflows.VideoJobInput) error {
	opts := client.StartWorkflowOptions{
		ID:        input.JobID,
		TaskQueue: s.taskQueue,
	}
	_, err := s.client.ExecuteWorkflow(ctx, opts, workflows.VideoProcessingWorkflow, input)
	return err
}

func (s *TemporalJobService) GetJobStatus(ctx context.Context, jobID string) (*media.JobStatus, error) {
	desc, err := s.client.DescribeWorkflowExecution(ctx, jobID, "")
	if err != nil {
		return nil, err
	}

	wfStatus := desc.WorkflowExecutionInfo.Status
	switch wfStatus {
	case enumspb.WORKFLOW_EXECUTION_STATUS_COMPLETED:
		var res media.JobStatus
		if err := s.client.GetWorkflow(ctx, jobID, "").Get(ctx, &res); err != nil {
			return nil, err
		}
		return &res, nil
	case enumspb.WORKFLOW_EXECUTION_STATUS_CANCELED, enumspb.WORKFLOW_EXECUTION_STATUS_TERMINATED:
		return &media.JobStatus{
			JobID: jobID,
			Stage: media.StageCancelled,
		}, nil
	case enumspb.WORKFLOW_EXECUTION_STATUS_FAILED, enumspb.WORKFLOW_EXECUTION_STATUS_TIMED_OUT:
		return &media.JobStatus{
			JobID: jobID,
			Stage: media.StageFailed,
			Error: wfStatus.String(),
		}, nil
	default:
		resp, err := s.client.QueryWorkflow(ctx, jobID, "", workflows.QueryJobStatus)
		if err != nil {
			return &media.JobStatus{
				JobID: jobID,
				Stage: media.StagePreprocessing,
			}, nil
		}
		var status media.JobStatus
		if err := resp.Get(&status); err != nil {
			return nil, err
		}
		return &status, nil
	}
}

func (s *TemporalJobService) CancelJob(ctx context.Context, jobID string) error {
	return s.client.CancelWorkflow(ctx, jobID, "")
}

func (s *TemporalJobService) ConfirmTimeline(ctx context.Context, jobID string, selections []activities.ManualTimelineSelection) error {
	return s.client.SignalWorkflow(ctx, jobID, "", workflows.SignalConfirmTimeline, workflows.ConfirmTimelineSignal{
		Selections: selections,
	})
}

func (s *TemporalJobService) StartReRender(ctx context.Context, input workflows.ReRenderInput) (string, error) {
	renderID := fmt.Sprintf("%s-rerender-%d", input.JobID, time.Now().UnixMilli())
	opts := client.StartWorkflowOptions{
		ID:        renderID,
		TaskQueue: s.taskQueue,
	}
	if _, err := s.client.ExecuteWorkflow(ctx, opts, workflows.ReRenderWorkflow, input); err != nil {
		return "", err
	}
	return renderID, nil
}

type jobHandler struct {
	storage        storage.Strategy
	jobs           JobService
	maxFileSizeMB  int64
}

func (h *jobHandler) upload(c *gin.Context) {
	if h.storage == nil || h.jobs == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "job service not configured"})
		return
	}

	// Enforce upload size limit at the HTTP reader level before any buffering.
	if h.maxFileSizeMB > 0 {
		maxBytes := h.maxFileSizeMB * 1024 * 1024
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBytes)
	}

	mr, err := c.Request.MultipartReader()
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "expected multipart/form-data request"})
		return
	}

	var uploadedKey string
	var jobID string
	var keywords []string
	var subtitleLang string
	var directionMode string
	var style string
	var animationMode string
	var subtitleAnim string
	exportCfg := composition.DefaultExportConfig()
	hasExportOverride := false

	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				c.JSON(http.StatusRequestEntityTooLarge, gin.H{
					"error": fmt.Sprintf("file exceeds maximum allowed size of %d MB", h.maxFileSizeMB),
				})
				return
			}
			c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("read multipart: %v", err)})
			return
		}

		switch part.FormName() {
		case "keywords":
			raw, _ := io.ReadAll(io.LimitReader(part, 2048))
			_ = part.Close()
			keywords = parseKeywords(string(raw))
			continue
		case "subtitle_language":
			raw, _ := io.ReadAll(io.LimitReader(part, 32))
			_ = part.Close()
			subtitleLang = strings.TrimSpace(string(raw))
			continue
		case "direction_mode":
			raw, _ := io.ReadAll(io.LimitReader(part, 32))
			_ = part.Close()
			directionMode = strings.TrimSpace(string(raw))
			continue
		case "style":
			raw, _ := io.ReadAll(io.LimitReader(part, 64))
			_ = part.Close()
			style = strings.TrimSpace(string(raw))
			continue
		case "animation_mode":
			raw, _ := io.ReadAll(io.LimitReader(part, 32))
			_ = part.Close()
			animationMode = strings.TrimSpace(string(raw))
			continue
		case "subtitle_animation":
			raw, _ := io.ReadAll(io.LimitReader(part, 32))
			_ = part.Close()
			subtitleAnim = strings.TrimSpace(string(raw))
			continue
		case "aspect_ratio":
			raw, _ := io.ReadAll(io.LimitReader(part, 16))
			_ = part.Close()
			if ar := strings.TrimSpace(string(raw)); ar != "" {
				exportCfg.AspectRatio = composition.AspectRatio(ar)
				hasExportOverride = true
			}
			continue
		case "layout":
			raw, _ := io.ReadAll(io.LimitReader(part, 32))
			_ = part.Close()
			if lay := strings.TrimSpace(string(raw)); lay != "" {
				exportCfg.Layout = composition.LayoutMode(lay)
				hasExportOverride = true
			}
			continue
		case "quality":
			raw, _ := io.ReadAll(io.LimitReader(part, 16))
			_ = part.Close()
			if q := strings.TrimSpace(string(raw)); q != "" {
				exportCfg.Quality = composition.QualityPreset(q)
				hasExportOverride = true
			}
			continue
		}

		if part.FormName() != "video" || uploadedKey != "" {
			_ = part.Close()
			continue
		}

		filename := part.FileName()
		if err := media.ValidateExtension(filename); err != nil {
			_ = part.Close()
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		// Sniff only the first 512 bytes for container magic bytes without buffering the video.
		header := make([]byte, 512)
		n, readErr := io.ReadFull(part, header)
		if readErr != nil && !errors.Is(readErr, io.ErrUnexpectedEOF) && !errors.Is(readErr, io.EOF) {
			_ = part.Close()
			c.JSON(http.StatusBadRequest, gin.H{"error": "failed to read video header"})
			return
		}
		if err := media.ValidateVideoHeader(header[:n]); err != nil {
			_ = part.Close()
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		jobID, err = newJobID()
		if err != nil {
			_ = part.Close()
			c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to generate job id"})
			return
		}

		ext := strings.ToLower(filepath.Ext(filename))
		uploadedKey = fmt.Sprintf("jobs/%s/input%s", jobID, ext)
		stream := io.MultiReader(bytes.NewReader(header[:n]), part)

		contentType := part.Header.Get("Content-Type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}

		if err := h.storage.Put(c.Request.Context(), uploadedKey, stream, -1, contentType); err != nil {
			_ = part.Close()
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				_ = h.storage.Delete(context.Background(), uploadedKey)
				c.JSON(http.StatusRequestEntityTooLarge, gin.H{
					"error": fmt.Sprintf("file exceeds maximum allowed size of %d MB", h.maxFileSizeMB),
				})
				return
			}
			c.JSON(http.StatusInternalServerError, gin.H{"error": fmt.Sprintf("store video: %v", err)})
			return
		}
		_ = part.Close()
	}

	if uploadedKey == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "missing 'video' file field"})
		return
	}

	wfInput := workflows.VideoJobInput{
		JobID:             jobID,
		InputKey:          uploadedKey,
		Keywords:          keywords,
		SubtitleLanguage:  subtitleLang,
		DirectionMode:     directionMode,
		Style:             story.VisualStyle(style),
		AnimationMode:     animationMode,
		SubtitleAnimation: subtitleAnim,
	}
	if hasExportOverride {
		wfInput.ExportConfig = &exportCfg
	}

	if err := h.jobs.StartVideoJob(c.Request.Context(), wfInput); err != nil {
		// Clean up orphaned upload on workflow dispatch failure.
		_ = h.storage.Delete(context.Background(), uploadedKey)
		c.JSON(http.StatusInternalServerError, gin.H{"error": fmt.Sprintf("start workflow: %v", err)})
		return
	}

	c.JSON(http.StatusAccepted, media.JobStatus{
		JobID:    jobID,
		Stage:    media.StageUploaded,
		Progress: 5,
		InputKey: uploadedKey,
	})
}

func (h *jobHandler) getStatus(c *gin.Context) {
	if h.jobs == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "job service not configured"})
		return
	}
	jobID := c.Param("id")
	status, err := h.jobs.GetJobStatus(c.Request.Context(), jobID)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": fmt.Sprintf("job %q not found: %v", jobID, err)})
		return
	}
	c.JSON(http.StatusOK, status)
}

func (h *jobHandler) cancel(c *gin.Context) {
	if h.jobs == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "job service not configured"})
		return
	}
	jobID := c.Param("id")
	if err := h.jobs.CancelJob(c.Request.Context(), jobID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": fmt.Sprintf("cancel job: %v", err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"job_id": jobID, "status": "cancelling"})
}

func (h *jobHandler) confirmTimeline(c *gin.Context) {
	if h.jobs == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "job service not configured"})
		return
	}
	jobID := c.Param("id")
	var body struct {
		Selections []activities.ManualTimelineSelection `json:"selections"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("invalid timeline selections: %v", err)})
		return
	}
	if err := h.jobs.ConfirmTimeline(c.Request.Context(), jobID, body.Selections); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": fmt.Sprintf("confirm timeline: %v", err)})
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"job_id": jobID, "status": "timeline_confirmed"})
}

func (h *jobHandler) reRender(c *gin.Context) {
	if h.jobs == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "job service not configured"})
		return
	}
	jobID := c.Param("id")
	status, err := h.jobs.GetJobStatus(c.Request.Context(), jobID)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": fmt.Sprintf("job %q not found: %v", jobID, err)})
		return
	}
	if status.StoryboardKey == "" || status.InputKey == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "job storyboard is not ready to re-render"})
		return
	}

	var body struct {
		AnimationMode string                               `json:"animation_mode,omitempty"`
		ExportConfig  *composition.ExportConfig            `json:"export_config,omitempty"`
		Selections    []activities.ManualTimelineSelection `json:"selections,omitempty"`
	}
	_ = c.ShouldBindJSON(&body)

	var expDur float64
	if status.Metadata != nil {
		expDur = status.Metadata.DurationSec
	}

	renderID, err := h.jobs.StartReRender(c.Request.Context(), workflows.ReRenderInput{
		JobID:            jobID,
		InputKey:         status.InputKey,
		TranscriptKey:    status.TranscriptKey,
		StoryboardKey:    status.StoryboardKey,
		SubtitlesASSKey:  status.SubtitlesASSKey,
		AnimationMode:    body.AnimationMode,
		ExpectedDuration: expDur,
		ExportConfig:     body.ExportConfig,
		Selections:       body.Selections,
	})
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": fmt.Sprintf("start re-render: %v", err)})
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"job_id": jobID, "render_id": renderID, "status": "rerendering"})
}

func newJobID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return "job-" + hex.EncodeToString(b), nil
}

func parseKeywords(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if s := strings.TrimSpace(part); s != "" {
			out = append(out, s)
		}
	}
	return out
}
