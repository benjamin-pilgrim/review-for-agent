package main

import (
	"slices"
	"testing"
)

func TestSortReviewPaths(t *testing.T) {
	paths := []string{
		"app/components/button.tsx",
		"z-last.ts",
		"app.config.js",
		"app/readme.md",
		"app/assets/logo.svg",
		"README.md",
		"app/components/index.ts",
		"foo/bar.ts",
		"foo.txt",
	}

	sortReviewPaths(paths)

	want := []string{
		"README.md",
		"app.config.js",
		"foo.txt",
		"z-last.ts",
		"app/readme.md",
		"app/assets/logo.svg",
		"app/components/button.tsx",
		"app/components/index.ts",
		"foo/bar.ts",
	}

	if !slices.Equal(paths, want) {
		t.Fatalf("unexpected order:\n got: %v\nwant: %v", paths, want)
	}
}

func TestCompareReviewPaths(t *testing.T) {
	tests := []struct {
		name string
		a    string
		b    string
		want int
	}{
		{
			name: "file before folder at root",
			a:    "app.config.js",
			b:    "app/index.ts",
			want: -1,
		},
		{
			name: "file before folder inside shared parent",
			a:    "app/readme.md",
			b:    "app/components/button.tsx",
			want: -1,
		},
		{
			name: "same prefix shorter file before deeper path",
			a:    "foo",
			b:    "foo/bar.ts",
			want: -1,
		},
		{
			name: "alphabetical within same kind",
			a:    "app/assets/logo.svg",
			b:    "app/components/button.tsx",
			want: -1,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := compareReviewPaths(tt.a, tt.b)
			if got != tt.want {
				t.Fatalf("compareReviewPaths(%q, %q) = %d, want %d", tt.a, tt.b, got, tt.want)
			}

			gotReverse := compareReviewPaths(tt.b, tt.a)
			if gotReverse != -tt.want {
				t.Fatalf("compareReviewPaths(%q, %q) = %d, want %d", tt.b, tt.a, gotReverse, -tt.want)
			}
		})
	}
}
