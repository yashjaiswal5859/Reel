package videogen_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"reel/internal/ai/videogen"
)

func TestFal_GenerateVideo(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/fal-ai/kling-video/v2/master/image-to-video":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status_url":   srv.URL + "/status/1",
				"response_url": srv.URL + "/result/1",
			})
		case "/status/1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "COMPLETED"})
		case "/result/1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"video": map[string]string{"url": srv.URL + "/clip.mp4"}})
		case "/clip.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write([]byte("fake-mp4-bytes"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := videogen.NewFalWithBaseURL(srv.URL, "test-fal-key", "fal-ai/kling-video/v2/master/image-to-video", srv.Client())
	resp, err := client.Generate(context.Background(), videogen.GenerateRequest{
		Prompt:         "A brown monkey writing in a jungle",
		SourceImageURL: "https://example.com/scene.png",
		DurationSec:    5,
	})
	require.NoError(t, err)
	assert.Equal(t, "fal", resp.Provider)
	assert.Equal(t, []byte("fake-mp4-bytes"), resp.VideoBytes)
}

func TestReplicate_GenerateVideo(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/models/minimax/video-01-live/predictions":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":     "pred_1",
				"status": "succeeded",
				"output": srv.URL + "/out.mp4",
			})
		case "/out.mp4":
			_, _ = w.Write([]byte("replicate-mp4"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := videogen.NewReplicateWithBaseURL(srv.URL, "test-rep-key", "minimax/video-01-live", srv.Client())
	resp, err := client.Generate(context.Background(), videogen.GenerateRequest{
		Prompt:         "A lion roaring in the forest",
		SourceImageURL: "https://example.com/lion.png",
		DurationSec:    5,
	})
	require.NoError(t, err)
	assert.Equal(t, "replicate", resp.Provider)
	assert.Equal(t, []byte("replicate-mp4"), resp.VideoBytes)
}
