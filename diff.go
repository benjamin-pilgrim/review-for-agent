package main

import (
	"bufio"
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
)

type ReviewMode string

type ReviewFileSummary struct {
	Path      string `json:"path"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
}

const (
	ReviewModeChanges  ReviewMode = "changes"
	ReviewModeSnapshot ReviewMode = "snapshot"
)

var rfaIgnorePathspecExcludes []string
var rfaIgnoreExcludeFile string

var alwaysIgnoredPatterns = []string{
	"**/package-lock.json",
	"**/pnpm-lock.yaml",
}

func configureRFAIgnore(path string) (int, error) {
	file, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			rfaIgnorePathspecExcludes = nil
			rfaIgnoreExcludeFile = ""
			return 0, nil
		}
		return 0, fmt.Errorf("open %s: %w", path, err)
	}
	defer file.Close()

	patterns := make([]string, 0)
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		patterns = append(patterns, line)
	}
	if err := scanner.Err(); err != nil {
		return 0, fmt.Errorf("read %s: %w", path, err)
	}

	rfaIgnorePathspecExcludes = buildPathspecExcludes(patterns)
	if len(patterns) > 0 {
		rfaIgnoreExcludeFile = path
	} else {
		rfaIgnoreExcludeFile = ""
	}
	return len(patterns), nil
}

func buildPathspecExcludes(patterns []string) []string {
	excludes := make([]string, 0, len(patterns))
	for _, pattern := range patterns {
		p := strings.TrimSpace(pattern)
		p = strings.TrimPrefix(p, "./")
		p = strings.TrimPrefix(p, "/")
		if p == "" {
			continue
		}
		if strings.HasSuffix(p, "/") {
			p += "**"
		}
		excludes = append(excludes, ":(exclude,glob,top)"+p)
	}
	return excludes
}

func trackedDiffArgs() []string {
	args := []string{"diff", "HEAD"}
	excludes := allPathspecExcludes()
	if len(excludes) == 0 {
		return args
	}
	args = append(args, "--", ".")
	args = append(args, excludes...)
	return args
}

func trackedListArgs() []string {
	args := []string{"ls-files", "--cached", "-z"}
	excludes := allPathspecExcludes()
	if len(excludes) == 0 {
		return args
	}
	args = append(args, "--", ".")
	args = append(args, excludes...)
	return args
}

func untrackedListArgs() []string {
	args := []string{"ls-files", "--others", "--exclude-standard", "-z"}
	for _, pattern := range alwaysIgnoredPatterns {
		args = append(args, "--exclude", pattern)
	}
	if rfaIgnoreExcludeFile != "" {
		args = append(args, "--exclude-from", rfaIgnoreExcludeFile)
	}
	return args
}

func allPathspecExcludes() []string {
	excludes := make([]string, 0, len(alwaysIgnoredPatterns)+len(rfaIgnorePathspecExcludes))
	excludes = append(excludes, buildPathspecExcludes(alwaysIgnoredPatterns)...)
	excludes = append(excludes, rfaIgnorePathspecExcludes...)
	return excludes
}

func getGitDiff(mode ReviewMode) (string, error) {
	switch mode {
	case ReviewModeSnapshot:
		return getSnapshotDiff()
	case ReviewModeChanges:
		return getWorkingTreeDiff()
	default:
		return "", fmt.Errorf("unsupported review mode: %s", mode)
	}
}

func getWorkingTreeDiff() (string, error) {
	// Tracked file changes (staged + unstaged vs HEAD)
	cmd := exec.Command("git", trackedDiffArgs()...)
	tracked, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("git diff HEAD failed: %w", err)
	}

	// Untracked files
	files, err := listFiles(untrackedListArgs())
	if err != nil {
		return string(tracked), nil // non-fatal: just return tracked diff
	}

	var result strings.Builder
	result.Write(tracked)

	for _, f := range files {
		appendFileSnapshotDiff(&result, f)
	}

	return result.String(), nil
}

func getSnapshotDiff() (string, error) {
	files, err := listSnapshotFiles()
	if err != nil {
		return "", err
	}
	var result strings.Builder
	for _, f := range files {
		appendFileSnapshotDiff(&result, f)
	}
	return result.String(), nil
}

func listReviewFiles(mode ReviewMode) ([]ReviewFileSummary, error) {
	switch mode {
	case ReviewModeSnapshot:
		return listSnapshotReviewFiles()
	case ReviewModeChanges:
		return nil, nil
	default:
		return nil, fmt.Errorf("unsupported review mode: %s", mode)
	}
}

func listSnapshotReviewFiles() ([]ReviewFileSummary, error) {
	files, err := listSnapshotFiles()
	if err != nil {
		return nil, err
	}

	summaries := make([]ReviewFileSummary, 0, len(files))
	for _, file := range files {
		summaries = append(summaries, ReviewFileSummary{
			Path:      file,
			Additions: countFileLines(file),
			Deletions: 0,
		})
	}
	return summaries, nil
}

func listSnapshotFiles() ([]string, error) {
	trackedFiles, err := listFiles(trackedListArgs())
	if err != nil {
		return nil, fmt.Errorf("git ls-files failed: %w", err)
	}

	untrackedFiles, err := listFiles(untrackedListArgs())
	if err != nil {
		untrackedFiles = nil
	}

	files := append(trackedFiles, untrackedFiles...)
	sortReviewPaths(files)
	return files, nil
}

func sortReviewPaths(paths []string) {
	slices.SortFunc(paths, compareReviewPaths)
}

func compareReviewPaths(a, b string) int {
	aParts := strings.Split(a, "/")
	bParts := strings.Split(b, "/")
	sharedDepth := min(len(aParts), len(bParts))

	for i := 0; i < sharedDepth; i++ {
		if aParts[i] == bParts[i] {
			continue
		}

		aIsFileAtLevel := i == len(aParts)-1
		bIsFileAtLevel := i == len(bParts)-1
		if aIsFileAtLevel != bIsFileAtLevel {
			if aIsFileAtLevel {
				return -1
			}
			return 1
		}

		if aParts[i] < bParts[i] {
			return -1
		}
		return 1
	}

	switch {
	case len(aParts) < len(bParts):
		return -1
	case len(aParts) > len(bParts):
		return 1
	default:
		return 0
	}
}

func getReviewFileDiff(mode ReviewMode, path string) (string, error) {
	switch mode {
	case ReviewModeSnapshot:
		return getSnapshotFileDiff(path)
	case ReviewModeChanges:
		return "", fmt.Errorf("file-on-demand diffs are not supported for review mode: %s", mode)
	default:
		return "", fmt.Errorf("unsupported review mode: %s", mode)
	}
}

func getSnapshotFileDiff(path string) (string, error) {
	allowedFiles, err := listSnapshotFiles()
	if err != nil {
		return "", err
	}

	if !slices.Contains(allowedFiles, path) {
		return "", fmt.Errorf("file not available for review: %s", path)
	}

	return fileSnapshotDiff(path), nil
}

func listFiles(args []string) ([]string, error) {
	cmd := exec.Command("git", args...)
	output, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	if len(output) == 0 {
		return nil, nil
	}

	parts := strings.Split(string(output), "\x00")
	files := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			continue
		}
		files = append(files, part)
	}
	return files, nil
}

func appendFileSnapshotDiff(result *strings.Builder, file string) {
	result.WriteString(fileSnapshotDiff(file))
}

func fileSnapshotDiff(file string) string {
	cmd := exec.Command("git", "diff", "--no-index", "--", "/dev/null", file)
	out, _ := cmd.Output()
	return string(out)
}

func countFileLines(path string) int {
	data, err := os.ReadFile(path)
	if err != nil || len(data) == 0 {
		return 0
	}

	count := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		count++
	}
	return count
}
