import { FileDiff } from "@pierre/diffs/react";
import { type DiffLineAnnotation, type FileDiffMetadata, type FileDiffOptions } from "@pierre/diffs";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { fetchDiff, fetchFileDiff, fetchReviewFiles, submitComments } from "./api";
import {
  annotationSideToCommentSide,
  createLineAnnotations,
  parsePatchToFirstFileDiff,
  createSelectedRange,
  parsePatchToFileDiffs,
} from "./diffAdapter";
import type {
  AnnotationMeta,
  DraftComment,
  ReviewComment,
  ReviewFileSummary,
  ReviewMode,
  Side,
  SubmitComment,
} from "./types";

type DiffView = "unified" | "split";

type RangeAnchor = {
  file: string;
  line: number;
  side: Side;
};

type CommentsByFile = Map<string, { line: ReviewComment[]; file: ReviewComment[] }>;

type PersistedReviewState = {
  expandedFileKeys: string[];
  completedFileKeys: string[];
};

const REVIEW_STATE_STORAGE_PREFIX = "rfa-review-state";

function isPrimarySubmitHotkey(event: { key: string; metaKey: boolean; ctrlKey: boolean }): boolean {
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}

function copyTextWithLegacyApi(text: string): boolean {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand("copy");
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

function formatLineRef(startLine: number | null, endLine: number | null): string {
  if (startLine === null) {
    return "(file-level)";
  }

  if (endLine !== null && endLine !== startLine) {
    return `Lines ${startLine}-${endLine}`;
  }

  return `Line ${startLine}`;
}

function getFileName(fileDiff: FileDiffMetadata): string {
  return fileDiff.name || fileDiff.prevName || "(unknown file)";
}

function getFileStats(fileDiff: FileDiffMetadata): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines;
    deletions += hunk.deletionLines;
  }

  return { additions, deletions };
}

function getCommentsForFile(commentsByFile: CommentsByFile, file: string) {
  return commentsByFile.get(file) ?? { line: [], file: [] };
}

function hashFileKeys(keys: string[]): string {
  let hash = 0;
  for (const key of keys) {
    for (let index = 0; index < key.length; index += 1) {
      hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
    }
  }

  return hash.toString(36);
}

function buildReviewStateStorageKey(reviewMode: ReviewMode, fileKeys: string[]): string | null {
  if (typeof window === "undefined" || fileKeys.length === 0) {
    return null;
  }

  return [
    REVIEW_STATE_STORAGE_PREFIX,
    window.location.pathname,
    reviewMode,
    fileKeys.length,
    hashFileKeys(fileKeys),
  ].join(":");
}

function readPersistedReviewState(storageKey: string | null): PersistedReviewState | null {
  if (!storageKey || typeof window === "undefined") {
    return null;
  }

  const raw = window.sessionStorage.getItem(storageKey);
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as PersistedReviewState;
    return {
      expandedFileKeys: Array.isArray(parsed.expandedFileKeys) ? parsed.expandedFileKeys : [],
      completedFileKeys: Array.isArray(parsed.completedFileKeys) ? parsed.completedFileKeys : [],
    };
  } catch {
    return null;
  }
}

function writePersistedReviewState(storageKey: string | null, state: PersistedReviewState): void {
  if (!storageKey || typeof window === "undefined") {
    return;
  }

  window.sessionStorage.setItem(storageKey, JSON.stringify(state));
}

function findNextUnviewedFileKey(fileKeys: string[], completedFileKeys: Set<string>, currentKey: string): string | null {
  if (fileKeys.length === 0) {
    return null;
  }

  const startIndex = fileKeys.indexOf(currentKey);
  if (startIndex === -1) {
    return fileKeys.find((key) => !completedFileKeys.has(key)) ?? null;
  }

  for (let offset = 1; offset < fileKeys.length; offset += 1) {
    const key = fileKeys[(startIndex + offset) % fileKeys.length];
    if (!completedFileKeys.has(key)) {
      return key;
    }
  }

  return null;
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  if (target.isContentEditable) {
    return true;
  }

  const entryTarget = target.closest("textarea, input, select, [contenteditable='true']");
  return entryTarget instanceof HTMLElement;
}

function InlineDraftAnnotation({
  draft,
  onSave,
  onCancel,
}: {
  draft: DraftComment;
  onSave: (body: string) => void;
  onCancel: () => void;
}) {
  const [body, setBody] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const handleSave = () => {
    const trimmed = body.trim();
    if (!trimmed) {
      return;
    }
    onSave(trimmed);
  };

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  return (
    <div className="rfa-comment-form">
      <div className="rfa-comment-form-label">
        {draft.file} - {formatLineRef(draft.startLine, draft.endLine)}
      </div>
      <textarea
        className="rfa-comment-textarea"
        placeholder="Leave a comment..."
        rows={3}
        ref={textareaRef}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (!isPrimarySubmitHotkey(event)) {
            return;
          }
          event.preventDefault();
          handleSave();
        }}
      />
      <div className="rfa-comment-actions">
        <button className="rfa-btn rfa-btn-cancel" onClick={onCancel} type="button">
          Cancel
        </button>
        <button
          className="rfa-btn rfa-btn-save"
          onClick={handleSave}
          type="button"
        >
          Save
        </button>
      </div>
    </div>
  );
}

function FileLevelCommentForm({
  file,
  onSave,
  onCancel,
}: {
  file: string;
  onSave: (body: string) => void;
  onCancel: () => void;
}) {
  const [body, setBody] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const handleSave = () => {
    const trimmed = body.trim();
    if (!trimmed) {
      return;
    }
    onSave(trimmed);
  };

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  return (
    <div className="rfa-file-comment-form-wrapper">
      <div className="rfa-comment-form">
        <div className="rfa-comment-form-label">{file} - (file-level)</div>
        <textarea
          className="rfa-comment-textarea"
          placeholder="Leave a file-level comment..."
          rows={3}
          ref={textareaRef}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (!isPrimarySubmitHotkey(event)) {
              return;
            }
            event.preventDefault();
            handleSave();
          }}
        />
        <div className="rfa-comment-actions">
          <button className="rfa-btn rfa-btn-cancel" onClick={onCancel} type="button">
            Cancel
          </button>
          <button
            className="rfa-btn rfa-btn-save"
            onClick={handleSave}
            type="button"
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

const FileSection = memo(function FileSection({
  fileDiff,
  fileKey,
  file,
  additions,
  deletions,
  view,
  reviewMode,
  expanded,
  completed,
  loadError,
  submitted,
  commentsByFile,
  activeDraft,
  fileDraftTarget,
  rangeAnchor,
  onLineClick,
  onSaveLineDraft,
  onCancelLineDraft,
  onSaveFileComment,
  onRemoveComment,
  onToggleFileDraft,
  onToggleExpanded,
  onToggleCompleted,
  onRetryLoad,
  sectionRef,
}: {
  fileDiff: FileDiffMetadata | null;
  fileKey: string;
  file: string;
  additions: number;
  deletions: number;
  view: DiffView;
  reviewMode: ReviewMode;
  expanded: boolean;
  completed: boolean;
  loadError: string | null;
  submitted: boolean;
  commentsByFile: CommentsByFile;
  activeDraft: DraftComment | null;
  fileDraftTarget: string | null;
  rangeAnchor: RangeAnchor | null;
  onLineClick: (file: string, lineNumber: number, side: Side, shiftKey: boolean, rangeAnchor: RangeAnchor | null) => void;
  onSaveLineDraft: (body: string) => void;
  onCancelLineDraft: () => void;
  onSaveFileComment: (file: string, body: string) => void;
  onRemoveComment: (id: number) => void;
  onToggleFileDraft: (file: string) => void;
  onToggleExpanded: (key: string) => void;
  onToggleCompleted: (key: string) => void;
  onRetryLoad: (key: string) => void;
  sectionRef: (key: string, node: HTMLDivElement | null) => void;
}) {
  const isDeletedFile = fileDiff?.type === "deleted";
  const { line: fileLineComments, file: fileLevelComments } = getCommentsForFile(commentsByFile, file);
  const draftForFile = activeDraft && activeDraft.file === file ? activeDraft : null;

  const lineAnnotations = createLineAnnotations(
    fileLineComments,
    draftForFile,
  ) as DiffLineAnnotation<AnnotationMeta>[];

  const options: FileDiffOptions<AnnotationMeta> = useMemo(() => ({
    diffStyle: view,
    theme: "github-dark",
    themeType: "dark",
    disableFileHeader: true,
    enableLineSelection: true,
    onLineNumberClick: (props) => {
      if (submitted) {
        return;
      }

      const clickedLine = props.lineNumber;
      const clickedSide = annotationSideToCommentSide(props.annotationSide);
      onLineClick(file, clickedLine, clickedSide, props.event.shiftKey, rangeAnchor);
    },
  }), [view, submitted, file, onLineClick, rangeAnchor]);

  const handleToggleFileDraft = useCallback(() => onToggleFileDraft(file), [file, onToggleFileDraft]);
  const handleCancelFileDraft = useCallback(() => onToggleFileDraft(file), [file, onToggleFileDraft]);
  const handleSaveFileComment = useCallback((body: string) => onSaveFileComment(file, body), [file, onSaveFileComment]);
  const handleToggleExpanded = useCallback(() => onToggleExpanded(fileKey), [fileKey, onToggleExpanded]);
  const handleToggleCompleted = useCallback(() => onToggleCompleted(fileKey), [fileKey, onToggleCompleted]);
  const handleRetryLoad = useCallback(() => onRetryLoad(fileKey), [fileKey, onRetryLoad]);
  const handleToolbarKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (reviewMode !== "snapshot") {
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      handleToggleExpanded();
      return;
    }

    if (event.key === " ") {
      event.preventDefault();
      handleToggleCompleted();
    }
  }, [handleToggleCompleted, handleToggleExpanded, reviewMode]);
  const showFileCommentButton = reviewMode !== "snapshot" || expanded || fileDraftTarget === file || fileLevelComments.length > 0;

  const renderFileLevelMetadata = () => (
    <div className="rfa-header-metadata">
      <div
        aria-expanded={reviewMode === "snapshot" ? expanded : undefined}
        className={`rfa-file-panel-toolbar ${reviewMode === "snapshot" ? "rfa-file-panel-toolbar-toggle" : ""}`}
        onClick={reviewMode === "snapshot" ? handleToggleExpanded : undefined}
        onKeyDown={reviewMode === "snapshot" ? handleToolbarKeyDown : undefined}
        role={reviewMode === "snapshot" ? "button" : undefined}
        tabIndex={reviewMode === "snapshot" ? 0 : undefined}
      >
        <div className="rfa-file-panel-header">
          {reviewMode === "snapshot" ? (
            <span className="rfa-file-panel-copy">
              <span className="rfa-file-panel-name">{file}</span>
              <span className="rfa-file-panel-stats">
                <span className="rfa-file-list-additions">+{additions}</span>
                <span className="rfa-file-list-deletions">-{deletions}</span>
              </span>
            </span>
          ) : (
            <div className="rfa-file-panel-copy">
              <span className="rfa-file-panel-name">{file}</span>
              <span className="rfa-file-panel-stats">
                <span className="rfa-file-list-additions">+{additions}</span>
                <span className="rfa-file-list-deletions">-{deletions}</span>
              </span>
            </div>
          )}
        </div>
        <div className="rfa-header-actions">
          {showFileCommentButton ? (
            <button
              className="rfa-btn rfa-file-comment-btn"
              onClick={(event) => {
                if (reviewMode === "snapshot") {
                  event.stopPropagation();
                }
                handleToggleFileDraft();
              }}
              type="button"
            >
              + File comment
            </button>
          ) : null}
          <button
            aria-pressed={completed}
            aria-label={completed ? `Mark ${file} as not viewed` : `Mark ${file} as viewed`}
            className={`rfa-viewed-toggle ${completed ? "is-viewed" : ""}`}
            onClick={(event) => {
              if (reviewMode === "snapshot") {
                event.stopPropagation();
              }
              handleToggleCompleted();
            }}
            title={completed ? "Viewed" : "Mark as viewed"}
            type="button"
          >
            <span className="rfa-viewed-toggle-box" aria-hidden="true">{completed ? "✓" : ""}</span>
          </button>
        </div>
      </div>

      {fileDraftTarget === file && !submitted ? (
        <div className="rfa-header-form-row">
          <FileLevelCommentForm
            file={file}
            onCancel={handleCancelFileDraft}
            onSave={handleSaveFileComment}
          />
        </div>
      ) : null}

      {fileLevelComments.length > 0 ? (
        <div className="rfa-header-comments">
          {fileLevelComments.map((comment) => (
            <div className="rfa-file-comment-card" data-comment-id={comment.id} key={comment.id}>
              <div className="rfa-comment-header">
                <span className="rfa-comment-location">{comment.file} - (file-level)</span>
                <button
                  className="rfa-btn rfa-btn-delete"
                  onClick={() => onRemoveComment(comment.id)}
                  type="button"
                >
                  Delete
                </button>
              </div>
              <div className="rfa-comment-body">{comment.body}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );

  if (isDeletedFile) {
    return (
      <div
        className="rfa-file-diff"
        data-file-key={fileKey}
        ref={(node) => sectionRef(fileKey, node)}
      >
        <div className="rfa-removed-file-card">
          <div className="rfa-removed-file-header">
            <span className="rfa-removed-file-name">{file}</span>
            <span className="rfa-removed-file-badge">Removed</span>
          </div>
          <p className="rfa-removed-file-note">This file was removed.</p>
          {renderFileLevelMetadata()}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`rfa-file-diff ${expanded ? "is-expanded" : "is-collapsed"}`}
      data-file-key={fileKey}
      ref={(node) => sectionRef(fileKey, node)}
    >
      <div className="rfa-file-level-panel">{renderFileLevelMetadata()}</div>
      {expanded ? (
        <div className="rfa-file-panel-body">
          {fileDiff ? (
            <FileDiff<AnnotationMeta>
              fileDiff={fileDiff}
              options={options}
              lineAnnotations={lineAnnotations}
              selectedLines={createSelectedRange(draftForFile)}
              renderAnnotation={(annotation) => {
                const metadata = annotation.metadata;
                if (!metadata) {
                  return null;
                }

                if (metadata.kind === "draft") {
                  return (
                    <InlineDraftAnnotation
                      draft={metadata.draft}
                      onCancel={onCancelLineDraft}
                      onSave={onSaveLineDraft}
                    />
                  );
                }

                const comment = metadata.comment;
                return (
                  <div className="rfa-comment-card" data-comment-id={comment.id}>
                    <div className="rfa-comment-header">
                      <span className="rfa-comment-location">
                        {comment.file} - {formatLineRef(comment.startLine, comment.endLine)}
                      </span>
                      <button
                        className="rfa-btn rfa-btn-delete"
                        onClick={() => onRemoveComment(comment.id)}
                        type="button"
                      >
                        Delete
                      </button>
                    </div>
                    <div className="rfa-comment-body">{comment.body}</div>
                  </div>
                );
              }}
            />
          ) : loadError ? (
            <div className="rfa-collapsed-file-card">
              <div>{loadError}</div>
              <button className="rfa-btn rfa-btn-cancel rfa-inline-retry-btn" onClick={handleRetryLoad} type="button">
                Retry
              </button>
            </div>
          ) : (
            <div className="rfa-collapsed-file-card">
              <div>Loading file contents...</div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
});

export default function App() {
  const [diffString, setDiffString] = useState("");
  const [snapshotFiles, setSnapshotFiles] = useState<ReviewFileSummary[]>([]);
  const [snapshotDiffs, setSnapshotDiffs] = useState<Record<string, string>>({});
  const [reviewMode, setReviewMode] = useState<ReviewMode>("changes");
  const [view, setView] = useState<DiffView>("unified");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [comments, setComments] = useState<ReviewComment[]>([]);
  const nextCommentIdRef = useRef(1);

  const [rangeAnchor, setRangeAnchor] = useState<RangeAnchor | null>(null);
  const [activeDraft, setActiveDraft] = useState<DraftComment | null>(null);
  const activeDraftRef = useRef<DraftComment | null>(null);
  activeDraftRef.current = activeDraft;
  const [fileDraftTarget, setFileDraftTarget] = useState<string | null>(null);

  const [submitted, setSubmitted] = useState(false);
  const [submittedText, setSubmittedText] = useState<string | null>(null);
  const [submittedMdPath, setSubmittedMdPath] = useState<string | null>(null);
  const [clipboardText, setClipboardText] = useState<string | null>(null);
  const [expandedFileKeys, setExpandedFileKeys] = useState<Set<string>>(() => new Set());
  const [completedFileKeys, setCompletedFileKeys] = useState<Set<string>>(() => new Set());
  const [snapshotDiffErrors, setSnapshotDiffErrors] = useState<Record<string, string>>({});
  const fileSectionRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const pendingScrollAnchorRef = useRef<{ key: string; top: number } | null>(null);
  const pendingInitialFocusKeyRef = useRef<string | null>(null);
  const snapshotDiffsRef = useRef<Record<string, string>>({});
  const snapshotDiffPromisesRef = useRef<Record<string, Promise<string>>>({});
  const globalCommentRef = useRef<HTMLTextAreaElement | null>(null);
  const isSecureContext = typeof window !== "undefined" && window.isSecureContext;

  useEffect(() => {
    let cancelled = false;

    fetchReviewFiles()
      .then(async (response) => {
        if (cancelled) {
          return;
        }

        setReviewMode(response.reviewMode);
        if (response.reviewMode === "snapshot") {
          setSnapshotFiles(response.files);
          setDiffString("");
          setSnapshotDiffs({});
          setSnapshotDiffErrors({});
          setLoading(false);
          return;
        }

        const diffResponse = await fetchDiff();
        if (cancelled) {
          return;
        }

        setSnapshotFiles([]);
        setSnapshotDiffs({});
        setSnapshotDiffErrors({});
        setDiffString(diffResponse.diff);
        setReviewMode(diffResponse.reviewMode);
        setLoading(false);
      })
      .catch((fetchError: unknown) => {
        if (cancelled) {
          return;
        }

        const message = fetchError instanceof Error ? fetchError.message : "Failed to fetch diff";
        setError(message);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    snapshotDiffsRef.current = snapshotDiffs;
  }, [snapshotDiffs]);

  const submitText = useMemo(() => {
    if (submittedText !== null) {
      return submittedText;
    }
    const count = comments.length;
    return `${count} ${count === 1 ? "comment" : "comments"}`;
  }, [comments.length, submittedText]);

  const reviewSubtitle = reviewMode === "snapshot"
    ? "Full current repo snapshot. Files open on demand to keep the page responsive."
    : "Uncommitted changes vs HEAD";

  const files = useMemo(
    () => (reviewMode === "changes" ? parsePatchToFileDiffs(diffString) : []),
    [diffString, reviewMode],
  );
  const snapshotFileDiffs = useMemo(() => {
    const entries = Object.entries(snapshotDiffs).map(([path, patch]) => [path, parsePatchToFirstFileDiff(patch)] as const);
    return Object.fromEntries(entries);
  }, [snapshotDiffs]);
  const fileSummaries = useMemo(
    () => {
      if (reviewMode === "snapshot") {
        return snapshotFiles.map((file) => ({
          key: file.path,
          file: file.path,
          additions: file.additions,
          deletions: file.deletions,
        }));
      }

      return files.map((fileDiff, index) => {
        const file = getFileName(fileDiff);
        const stats = getFileStats(fileDiff);
        return {
          key: `${file}-${index}`,
          file,
          additions: stats.additions,
          deletions: stats.deletions,
        };
      });
    },
    [files, reviewMode, snapshotFiles],
  );
  const fileKeys = useMemo(
    () => fileSummaries.map((summary) => summary.key),
    [fileSummaries],
  );
  const reviewStateStorageKey = useMemo(
    () => buildReviewStateStorageKey(reviewMode, fileKeys),
    [fileKeys, reviewMode],
  );

  const focusSectionHeader = useCallback((key: string | null) => {
    if (!key) {
      return;
    }

    window.requestAnimationFrame(() => {
      const section = fileSectionRefs.current[key];
      const header = section?.querySelector(".rfa-file-panel-toolbar-toggle");
      if (header instanceof HTMLElement) {
        header.focus();
      }
    });
  }, []);

  useEffect(() => {
    if (fileKeys.length === 0) {
      setExpandedFileKeys(new Set());
      setCompletedFileKeys(new Set());
      pendingInitialFocusKeyRef.current = null;
      return;
    }

    const validKeys = new Set(fileKeys);
    const persisted = readPersistedReviewState(reviewStateStorageKey);
    const nextCompletedKeys = (persisted?.completedFileKeys ?? []).filter((key) => validKeys.has(key));
    const completed = new Set(nextCompletedKeys);
    const persistedExpandedKeys = (persisted?.expandedFileKeys ?? []).filter((key) => validKeys.has(key));

    let expanded: Set<string>;
    if (reviewMode === "snapshot") {
      const fallbackKey = persistedExpandedKeys[0]
        ?? fileKeys.find((key) => !completed.has(key))
        ?? fileKeys[0]
        ?? null;
      expanded = fallbackKey ? new Set([fallbackKey]) : new Set();
      pendingInitialFocusKeyRef.current = persistedExpandedKeys.length === 0 ? fallbackKey : null;
    } else {
      expanded = persistedExpandedKeys.length > 0 ? new Set(persistedExpandedKeys) : new Set(fileKeys);
      pendingInitialFocusKeyRef.current = null;
    }

    setCompletedFileKeys(completed);
    setExpandedFileKeys(expanded);
  }, [fileKeys, reviewMode, reviewStateStorageKey]);

  useEffect(() => {
    const validKeys = new Set(fileKeys);
    writePersistedReviewState(reviewStateStorageKey, {
      expandedFileKeys: [...expandedFileKeys].filter((key) => validKeys.has(key)),
      completedFileKeys: [...completedFileKeys].filter((key) => validKeys.has(key)),
    });
  }, [completedFileKeys, expandedFileKeys, fileKeys, reviewStateStorageKey]);

  useLayoutEffect(() => {
    const pending = pendingScrollAnchorRef.current;
    if (!pending) {
      return;
    }

    pendingScrollAnchorRef.current = null;
    const section = fileSectionRefs.current[pending.key];
    if (!section) {
      return;
    }

    const nextTop = section.getBoundingClientRect().top;
    const offset = nextTop - pending.top;
    if (Math.abs(offset) > 1) {
      window.scrollBy({ top: offset, behavior: "auto" });
    }
  }, [expandedFileKeys]);

  const commentsByFile = useMemo(() => {
    const map: CommentsByFile = new Map();
    for (const comment of comments) {
      let entry = map.get(comment.file);
      if (!entry) {
        entry = { line: [], file: [] };
        map.set(comment.file, entry);
      }
      if (comment.startLine !== null) {
        entry.line.push(comment);
      } else {
        entry.file.push(comment);
      }
    }
    return map;
  }, [comments]);

  const hasFiles = fileSummaries.length > 0;

  const scrollToSection = useCallback((key: string | null) => {
    if (!key) {
      return;
    }

    window.requestAnimationFrame(() => {
      const section = fileSectionRefs.current[key];
      section?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  useEffect(() => {
    if (reviewMode !== "snapshot") {
      pendingInitialFocusKeyRef.current = null;
      return;
    }

    const key = pendingInitialFocusKeyRef.current;
    if (!key || !expandedFileKeys.has(key)) {
      return;
    }

    const activeElement = document.activeElement;
    if (activeElement && activeElement !== document.body) {
      return;
    }

    pendingInitialFocusKeyRef.current = null;
    focusSectionHeader(key);
  }, [expandedFileKeys, focusSectionHeader, reviewMode]);

  const loadSnapshotDiff = useCallback((path: string) => {
    if (snapshotDiffsRef.current[path] !== undefined) {
      return Promise.resolve(snapshotDiffsRef.current[path]);
    }

    const existingPromise = snapshotDiffPromisesRef.current[path];
    if (existingPromise) {
      return existingPromise;
    }

    const promise = fetchFileDiff(path)
      .then((diff) => {
        setSnapshotDiffErrors((previous) => {
          if (!(path in previous)) {
            return previous;
          }
          const next = { ...previous };
          delete next[path];
          return next;
        });
        setSnapshotDiffs((previous) => ({
          ...previous,
          [path]: diff,
        }));
        return diff;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : `Failed to load ${path}`;
        setSnapshotDiffErrors((previous) => ({
          ...previous,
          [path]: message,
        }));
        throw error;
      })
      .finally(() => {
        delete snapshotDiffPromisesRef.current[path];
      });

    snapshotDiffPromisesRef.current[path] = promise;
    return promise;
  }, []);

  useEffect(() => {
    if (reviewMode !== "snapshot" || expandedFileKeys.size === 0) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      for (const key of expandedFileKeys) {
        if (snapshotDiffsRef.current[key] !== undefined || snapshotDiffErrors[key]) {
          continue;
        }
        void loadSnapshotDiff(key).catch(() => {});
      }
    }, 140);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [expandedFileKeys, loadSnapshotDiff, reviewMode, snapshotDiffErrors]);

  const saveLineDraft = useCallback((body: string) => {
    const draft = activeDraftRef.current;
    if (!draft) {
      return;
    }

    const id = nextCommentIdRef.current++;
    setComments((previous) => [...previous, {
      id,
      file: draft.file,
      startLine: draft.startLine,
      endLine: draft.endLine,
      side: draft.side,
      body,
    }]);
    setActiveDraft(null);
    setRangeAnchor(null);
  }, []);

  const cancelLineDraft = useCallback(() => {
    setActiveDraft(null);
    setRangeAnchor(null);
  }, []);

  const saveFileComment = useCallback((file: string, body: string) => {
    const id = nextCommentIdRef.current++;
    const comment: ReviewComment = {
      id,
      file,
      startLine: null,
      endLine: null,
      side: "right",
      body,
    };
    setComments((previous) => [...previous, comment]);
    setFileDraftTarget(null);
  }, []);

  const removeComment = useCallback((id: number) => {
    setComments((previous) => previous.filter((comment) => comment.id !== id));
  }, []);

  const onLineClick = useCallback((file: string, lineNumber: number, side: Side, shiftKey: boolean, currentRangeAnchor: RangeAnchor | null) => {
    setFileDraftTarget(null);

    if (shiftKey && currentRangeAnchor && currentRangeAnchor.file === file) {
      const startLine = Math.min(currentRangeAnchor.line, lineNumber);
      const endLine = Math.max(currentRangeAnchor.line, lineNumber);

      setActiveDraft({
        file,
        startLine,
        endLine,
        side,
      });
      setRangeAnchor(null);
      return;
    }

    setRangeAnchor({
      file,
      line: lineNumber,
      side,
    });
    setActiveDraft({
      file,
      startLine: lineNumber,
      endLine: lineNumber,
      side,
    });
  }, []);

  const onToggleFileDraft = useCallback((file: string) => {
    setActiveDraft(null);
    setRangeAnchor(null);
    setFileDraftTarget((current) => (current === file ? null : file));
  }, []);

  const onToggleExpanded = useCallback((key: string) => {
    if (reviewMode === "snapshot") {
      const section = fileSectionRefs.current[key];
      pendingScrollAnchorRef.current = section
        ? { key, top: section.getBoundingClientRect().top }
        : null;
    }

    setExpandedFileKeys((previous) => {
      if (reviewMode === "snapshot") {
        if (previous.has(key)) {
          return new Set();
        }

        return new Set([key]);
      }

      const next = new Set(previous);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, [reviewMode]);

  const onRetryLoad = useCallback((key: string) => {
    setSnapshotDiffErrors((previous) => {
      if (!(key in previous)) {
        return previous;
      }
      const next = { ...previous };
      delete next[key];
      return next;
    });
    void loadSnapshotDiff(key).catch(() => {});
  }, [loadSnapshotDiff]);

  const onToggleCompleted = useCallback((key: string) => {
    setCompletedFileKeys((previous) => {
      const next = new Set(previous);
      const willBeViewed = !next.has(key);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }

      if (reviewMode === "snapshot" && willBeViewed) {
        const nextKey = findNextUnviewedFileKey(fileKeys, next, key);
        setExpandedFileKeys(nextKey ? new Set([nextKey]) : new Set());
        scrollToSection(nextKey);
        focusSectionHeader(nextKey);
      }

      return next;
    });
  }, [fileKeys, focusSectionHeader, reviewMode, scrollToSection]);

  const sectionRef = useCallback((key: string, node: HTMLDivElement | null) => {
    fileSectionRefs.current[key] = node;
  }, []);

  useEffect(() => {
    if (reviewMode !== "snapshot" || fileKeys.length === 0) {
      return;
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented || isTextEntryTarget(event.target)) {
        return;
      }

      const activeElement = document.activeElement;
      const section = activeElement instanceof HTMLElement
        ? activeElement.closest<HTMLElement>("[data-file-key]")
        : null;
      const currentKey = section?.dataset.fileKey
        ?? [...expandedFileKeys][0]
        ?? fileKeys[0]
        ?? null;

      if (!currentKey) {
        return;
      }

      event.preventDefault();
      const direction = event.shiftKey ? -1 : 1;
      const currentIndex = fileKeys.indexOf(currentKey);
      if (currentIndex === -1) {
        const wrappedKey = event.shiftKey ? fileKeys[fileKeys.length - 1] : fileKeys[0];
        setExpandedFileKeys(new Set([wrappedKey]));
        scrollToSection(wrappedKey);
        focusSectionHeader(wrappedKey);
        return;
      }

      const nextIndex = (currentIndex + direction + fileKeys.length) % fileKeys.length;
      const nextKey = fileKeys[nextIndex];

      setExpandedFileKeys(new Set([nextKey]));
      scrollToSection(nextKey);
      focusSectionHeader(nextKey);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [expandedFileKeys, fileKeys, focusSectionHeader, reviewMode, scrollToSection]);

  const handleManualCopy = useCallback(async () => {
    if (!clipboardText) {
      return;
    }

    let copied = false;

    if (isSecureContext && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(clipboardText);
        copied = true;
      } catch {
        copied = false;
      }
    } else {
      copied = copyTextWithLegacyApi(clipboardText);
    }

    if (!copied) {
      window.alert("Copy failed. Please copy the text manually from the markdown file.");
      return;
    }

    if (submittedMdPath) {
      setSubmittedText(`Review submitted - ${submittedMdPath} (copied to clipboard)`);
    }
  }, [clipboardText, isSecureContext, submittedMdPath]);

  const handleSubmit = async () => {
    const trimmedGlobal = globalCommentRef.current?.value.trim() ?? "";
    if (comments.length === 0 && trimmedGlobal.length === 0) {
      window.alert("No comments to submit");
      return;
    }

    const payloadComments: SubmitComment[] = comments.map((comment) => ({
      file: comment.file,
      startLine: comment.startLine,
      endLine: comment.endLine,
      side: comment.side,
      body: comment.body,
    }));

    try {
      let reviewDiff = diffString;
      if (reviewMode === "snapshot") {
        const loadedDiffs = await Promise.all(snapshotFiles.map((file) => loadSnapshotDiff(file.path)));
        reviewDiff = loadedDiffs.join("");
      }

      const response = await submitComments({
        diff: reviewDiff,
        globalComment: trimmedGlobal,
        comments: payloadComments,
      });

      setSubmitted(true);
      setSubmittedMdPath(response.mdPath);
      setClipboardText(response.clipboardText ?? null);
      setSubmittedText(`Review submitted - ${response.mdPath}`);

      if (response.clipboardText && isSecureContext && navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(response.clipboardText);
          setSubmittedText(`Review submitted - ${response.mdPath} (copied to clipboard)`);
        } catch {
          setSubmittedText(`Review submitted - ${response.mdPath}`);
        }
      }
    } catch (submitError: unknown) {
      const message = submitError instanceof Error ? submitError.message : "Failed to submit comments";
      window.alert(message);
    }
  };

  if (loading) {
    return (
      <div className="page-shell">
        <div className="empty-state">
          <h2>Loading review...</h2>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="page-shell">
        <div className="empty-state">
          <h2>Error</h2>
          <p>{error}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <div className="header">
        <div className="header-copy">
          <h1>Code Review</h1>
          <p>{reviewSubtitle}</p>
        </div>
        <div className="view-toggle">
          <div className="rfa-view-toggle-buttons">
            <button
              className={view === "unified" ? "active" : ""}
              onClick={() => setView("unified")}
              type="button"
            >
              Unified
            </button>
            <button
              className={view === "split" ? "active" : ""}
              onClick={() => setView("split")}
              type="button"
            >
              Split
            </button>
          </div>
        </div>
      </div>

      {!hasFiles ? (
        <div className="empty-state">
          <h2>{reviewMode === "snapshot" ? "No files to review" : "No changes"}</h2>
          <p>
            {reviewMode === "snapshot"
              ? "No tracked or eligible untracked files were found for snapshot review."
              : "No uncommitted changes found. Make some changes and refresh."}
          </p>
        </div>
      ) : (
        <div className="diff-container">
          {reviewMode === "snapshot"
            ? fileSummaries.map((summary) => (
              <FileSection
                key={summary.key}
                fileDiff={snapshotFileDiffs[summary.key] ?? null}
                fileKey={summary.key}
                file={summary.file}
                additions={summary.additions}
                deletions={summary.deletions}
                view={view}
                reviewMode={reviewMode}
                expanded={expandedFileKeys.has(summary.key)}
                completed={completedFileKeys.has(summary.key)}
                loadError={snapshotDiffErrors[summary.key] ?? null}
                submitted={submitted}
                commentsByFile={commentsByFile}
                activeDraft={activeDraft}
                fileDraftTarget={fileDraftTarget}
                rangeAnchor={rangeAnchor}
                onLineClick={onLineClick}
                onSaveLineDraft={saveLineDraft}
                onCancelLineDraft={cancelLineDraft}
                onSaveFileComment={saveFileComment}
                onRemoveComment={removeComment}
                onToggleFileDraft={onToggleFileDraft}
                onToggleExpanded={onToggleExpanded}
                onToggleCompleted={onToggleCompleted}
                onRetryLoad={onRetryLoad}
                sectionRef={sectionRef}
              />
            ))
            : files.map((fileDiff, index) => {
              const file = getFileName(fileDiff);
              const fileKey = `${file}-${index}`;
              const stats = getFileStats(fileDiff);

              return (
                <FileSection
                  key={fileKey}
                  fileDiff={fileDiff}
                  fileKey={fileKey}
                  file={file}
                  additions={stats.additions}
                  deletions={stats.deletions}
                  view={view}
                  reviewMode={reviewMode}
                  expanded={expandedFileKeys.has(fileKey)}
                  completed={completedFileKeys.has(fileKey)}
                  loadError={null}
                  submitted={submitted}
                  commentsByFile={commentsByFile}
                  activeDraft={activeDraft}
                  fileDraftTarget={fileDraftTarget}
                  rangeAnchor={rangeAnchor}
                  onLineClick={onLineClick}
                  onSaveLineDraft={saveLineDraft}
                  onCancelLineDraft={cancelLineDraft}
                  onSaveFileComment={saveFileComment}
                  onRemoveComment={removeComment}
                  onToggleFileDraft={onToggleFileDraft}
                  onToggleExpanded={onToggleExpanded}
                  onToggleCompleted={onToggleCompleted}
                  onRetryLoad={onRetryLoad}
                  sectionRef={sectionRef}
                />
              );
            })}
        </div>
      )}

      <div className={`submit-bar ${submitted ? "submitted" : ""}`}>
        {!submitted ? (
          <textarea
            className="rfa-comment-textarea submit-bar-textarea"
            id="global-comment"
            ref={globalCommentRef}
            placeholder="Overall review comment (optional)..."
            rows={2}
            onKeyDown={(event) => {
              if (!isPrimarySubmitHotkey(event)) {
                return;
              }
              event.preventDefault();
              void handleSubmit();
            }}
          />
        ) : null}
        <div className="submit-bar-actions">
          <span className="comment-count">{submitText}</span>
          {submitted && !isSecureContext && clipboardText ? (
            <button
              className="rfa-btn rfa-btn-cancel"
              onClick={() => void handleManualCopy()}
              type="button"
            >
              Copy prompt text
            </button>
          ) : null}
          <button
            className="rfa-btn rfa-btn-save submit-btn"
            disabled={submitted}
            onClick={handleSubmit}
            type="button"
          >
            Submit Review
          </button>
        </div>
      </div>
    </div>
  );
}
