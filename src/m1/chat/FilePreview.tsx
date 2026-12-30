import { useEffect, useState } from "react";
import type { WorkspacePreview } from "@/ports/workspace";
import { fileTypeInfo, highlightedText } from "./fileLanguage";
import { MediaExpandBadge, MediaViewer, type MediaViewerItem } from "./MediaViewer";

/**
 * The body of a file preview. The shell owns the read; this draws the tagged
 * value it handed over. Text keeps the mono block, an image stays inside the
 * panel width, and PDF pages stack so a long page can scroll without forcing
 * the sheet wider.
 */
export function FilePreview({ preview }: { preview: WorkspacePreview }) {
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);

  useEffect(() => {
    setViewerIndex(null);
  }, [preview.path]);

  const viewerItems: MediaViewerItem[] =
    preview.kind === "image"
      ? [{ id: preview.path, src: preview.dataUrl, alt: preview.name, title: preview.name }]
      : preview.kind === "pdf"
        ? preview.pages.map((page, index) => ({
            id: `${preview.path}-${index}`,
            src: page.dataUrl,
            alt: `${preview.name}, page ${index + 1}`,
            title: preview.name,
            caption: `Page ${index + 1}`
          }))
        : [];

  const viewer = (
    <MediaViewer
      open={viewerIndex !== null}
      onOpenChange={(open) => {
        if (!open) setViewerIndex(null);
      }}
      items={viewerItems}
      startIndex={viewerIndex ?? 0}
      noun={preview.kind === "pdf" ? "Page" : "Image"}
    />
  );

  if (preview.kind === "image") {
    return (
      <>
        <button
          type="button"
          aria-label={`View ${preview.name} larger`}
          title="View larger"
          onClick={() => setViewerIndex(0)}
          className="relative block w-full cursor-zoom-in overflow-hidden rounded-m1-sm border border-m1-line focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface"
        >
          <img
            data-testid="m1-chat-files-preview-image"
            src={preview.dataUrl}
            alt={preview.name}
            draggable={false}
            className="block w-full bg-m1-surface-2 object-contain"
          />
          <MediaExpandBadge />
        </button>
        {viewer}
      </>
    );
  }

  if (preview.kind === "pdf") {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {preview.pages.map((page, index) => (
          <figure key={page.dataUrl} className="flex min-w-0 flex-col gap-1">
            <button
              type="button"
              aria-label={`View ${preview.name}, page ${index + 1} larger`}
              title="View larger"
              onClick={() => setViewerIndex(index)}
              className="relative block w-full cursor-zoom-in overflow-hidden rounded-m1-sm border border-m1-line focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface"
            >
              <img
                data-testid="m1-chat-files-preview-pdf-page"
                src={page.dataUrl}
                alt={`${preview.name}, page ${index + 1}`}
                draggable={false}
                className="block w-full bg-m1-surface-2"
              />
              <MediaExpandBadge />
            </button>
            <figcaption className="text-m1-xs leading-5 text-m1-ink-3">Page {index + 1}</figcaption>
          </figure>
        ))}
        {preview.truncatedPages ? (
          <p
            data-testid="m1-chat-files-preview-truncated-pages"
            className="text-m1-xs text-m1-ink-3"
          >
            {`Showing the first ${preview.pages.length} of ${preview.pageCount} pages.`}
          </p>
        ) : null}
        {viewer}
      </div>
    );
  }

  if (preview.text === "") {
    return (
      <p data-testid="m1-chat-files-preview-empty" className="text-m1-sm leading-5 text-m1-ink-2">
        This file is empty.
      </p>
    );
  }

  const html = highlightedText(preview.text, fileTypeInfo(preview.name).language);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <pre
        data-testid="m1-chat-files-preview-text"
        tabIndex={0}
        aria-label={`Preview of ${preview.name}`}
        className="m1-file-preview overflow-visible whitespace-pre-wrap break-words font-mono text-m1-xs leading-5 text-m1-ink"
      >
        {html === null ? preview.text : <code dangerouslySetInnerHTML={{ __html: html }} />}
      </pre>
      {preview.truncated ? (
        <p data-testid="m1-chat-files-preview-truncated" className="text-m1-xs text-m1-ink-3">
          Showing the first 256 KB.
        </p>
      ) : null}
    </div>
  );
}
