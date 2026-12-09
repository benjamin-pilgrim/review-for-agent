import type {
  DiffResponse,
  ReviewFilesResponse,
  ReviewMode,
  SubmitRequest,
  SubmitResponse,
} from "./types";

export async function fetchReviewFiles(): Promise<ReviewFilesResponse> {
  const response = await fetch("/api/files");
  if (!response.ok) {
    throw new Error("Failed to fetch review files");
  }

  return response.json() as Promise<ReviewFilesResponse>;
}

export async function fetchDiff(): Promise<DiffResponse> {
  const response = await fetch("/api/diff");
  if (!response.ok) {
    throw new Error("Failed to fetch diff");
  }

  const reviewModeHeader = response.headers.get("X-RFA-Review-Mode");
  const reviewMode: ReviewMode = reviewModeHeader === "snapshot" ? "snapshot" : "changes";

  return {
    diff: await response.text(),
    reviewMode,
  };
}

export async function fetchFileDiff(path: string): Promise<string> {
  const response = await fetch(`/api/file-diff?path=${encodeURIComponent(path)}`);
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || `Failed to fetch diff for ${path}`);
  }

  return response.text();
}

export async function submitComments(payload: SubmitRequest): Promise<SubmitResponse> {
  const response = await fetch("/api/comments", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || "Failed to submit comments");
  }

  return response.json() as Promise<SubmitResponse>;
}
