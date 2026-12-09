package main

import (
	"embed"
	"encoding/json"
	"io/fs"
	"net/http"
)

type ServerOptions struct {
	ReviewMode ReviewMode
}

//go:embed all:frontend/build
var frontendBuildFS embed.FS

func startServer(addr string, options ServerOptions) error {
	mux := http.NewServeMux()

	// Serve Vite build assets from embedded frontend/build directory
	staticFiles, _ := fs.Sub(frontendBuildFS, "frontend/build")
	mux.Handle("GET /static/", http.StripPrefix("/static/", http.FileServer(http.FS(staticFiles))))

	mux.HandleFunc("GET /review", handleReview)
	mux.HandleFunc("GET /api/files", func(w http.ResponseWriter, r *http.Request) {
		handleFiles(w, r, options)
	})
	mux.HandleFunc("GET /api/file-diff", func(w http.ResponseWriter, r *http.Request) {
		handleFileDiff(w, r, options)
	})
	mux.HandleFunc("GET /api/diff", func(w http.ResponseWriter, r *http.Request) {
		handleDiff(w, r, options)
	})
	mux.HandleFunc("POST /api/comments", func(w http.ResponseWriter, r *http.Request) {
		handleComments(w, r, options)
	})
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/review", http.StatusFound)
			return
		}
		http.NotFound(w, r)
	})

	return http.ListenAndServe(addr, mux)
}

func handleReview(w http.ResponseWriter, r *http.Request) {
	data, err := fs.ReadFile(frontendBuildFS, "frontend/build/index.html")
	if err != nil {
		http.Error(w, "Failed to load review page", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write(data)
}

func handleDiff(w http.ResponseWriter, r *http.Request, options ServerOptions) {
	diff, err := getGitDiff(options.ReviewMode)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("X-RFA-Review-Mode", string(options.ReviewMode))
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Write([]byte(diff))
}

func handleFiles(w http.ResponseWriter, r *http.Request, options ServerOptions) {
	files, err := listReviewFiles(options.ReviewMode)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(struct {
		ReviewMode ReviewMode          `json:"reviewMode"`
		Files      []ReviewFileSummary `json:"files"`
	}{
		ReviewMode: options.ReviewMode,
		Files:      files,
	})
}

func handleFileDiff(w http.ResponseWriter, r *http.Request, options ServerOptions) {
	path := r.URL.Query().Get("path")
	if path == "" {
		http.Error(w, "missing file path", http.StatusBadRequest)
		return
	}

	diff, err := getReviewFileDiff(options.ReviewMode, path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Write([]byte(diff))
}
