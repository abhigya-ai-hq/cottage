import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { M1Composer } from "../M1Composer";
import { saveMessagePhotos } from "../photoStore";
import { initialTrustState, trustSurface } from "../trustStatus";
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";
import { M1UserMessage } from "./M1Turn";

const meta = {
  title: "M1/Media Viewer",
  parameters: { layout: "fullscreen" }
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

/** A mock document sheet so the fit and actual-size states have real detail. */
function mockPage(title: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200" viewBox="0 0 900 1200">
    <rect width="900" height="1200" fill="hsl(40 30% 96%)"/>
    <rect x="64" y="72" width="772" height="96" rx="10" fill="${accent}"/>
    <text x="96" y="136" font-family="system-ui, sans-serif" font-size="44" font-weight="600" fill="hsl(0 0% 100%)">${title}</text>
    <rect x="64" y="224" width="480" height="26" rx="6" fill="hsl(220 10% 30%)"/>
    <rect x="64" y="278" width="772" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="310" width="680" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="342" width="720" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="430" width="772" height="170" rx="10" fill="hsl(200 55% 88%)"/>
    <rect x="96" y="560" width="110" height="16" rx="3" fill="hsl(205 60% 45%)"/>
    <rect x="248" y="500" width="110" height="76" rx="3" fill="hsl(205 60% 55%)"/>
    <rect x="400" y="452" width="110" height="124" rx="3" fill="hsl(205 60% 62%)"/>
    <rect x="552" y="482" width="110" height="94" rx="3" fill="hsl(205 60% 50%)"/>
    <rect x="704" y="420" width="110" height="156" rx="3" fill="hsl(205 60% 40%)"/>
    <rect x="64" y="664" width="560" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="696" width="720" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="728" width="420" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <circle cx="730" cy="1020" r="74" fill="none" stroke="${accent}" stroke-width="10" opacity="0.75"/>
    <text x="730" y="1036" text-anchor="middle" font-family="system-ui, sans-serif" font-size="28" font-weight="700" fill="${accent}">PAID</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const PHOTO_ITEMS: readonly MediaViewerItem[] = [
  {
    id: "invoice",
    src: mockPage("Invoice 2481", "hsl(212 58% 44%)"),
    alt: "invoice.png",
    title: "invoice.png"
  },
  {
    id: "receipt",
    src: mockPage("Receipt", "hsl(154 45% 34%)"),
    alt: "receipt.png",
    title: "receipt.png"
  }
];

const PAGE_ITEMS: readonly MediaViewerItem[] = [
  {
    id: "contract-1",
    src: mockPage("Contract · 1", "hsl(24 72% 48%)"),
    alt: "contract.pdf, page 1",
    title: "contract.pdf",
    caption: "Page 1"
  },
  {
    id: "contract-2",
    src: mockPage("Contract · 2", "hsl(24 72% 48%)"),
    alt: "contract.pdf, page 2",
    title: "contract.pdf",
    caption: "Page 2"
  }
];

function ViewerStage({
  items,
  noun,
  startIndex = 0
}: {
  items: readonly MediaViewerItem[];
  noun: string;
  startIndex?: number;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div data-m1-app className="min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <button
        type="button"
        className="m-6 rounded-m1-sm border border-m1-line bg-m1-surface px-3 py-2 text-m1-sm"
        onClick={() => setOpen(true)}
      >
        Open viewer
      </button>
      <MediaViewer
        open={open}
        onOpenChange={setOpen}
        items={items}
        startIndex={startIndex}
        noun={noun}
      />
    </div>
  );
}

export const Photo: Story = {
  name: "Photo with next and previous",
  render: () => <ViewerStage items={PHOTO_ITEMS} noun="Photo" />
};

export const Page: Story = {
  name: "PDF page",
  render: () => <ViewerStage items={PAGE_ITEMS} noun="Page" startIndex={1} />
};

const SENT_PHOTO_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAAB4CAIAAAD6wG44AAABDklEQVR42u3coQ2AMBBA0Y7EFAzBTB0Mg6lAMAACi8DCEoQ7+pI/QZ+5ps2V6zz044ojACzAAizAAizAAgxYgAVYSYCHqSpggAEDBgwYsAALsAALMGDAgAEDFmABFmABBgwYMGDAAqycwPKrUoAFWIAFWIABC7AAC7AA623geWkKGGDAgAEDBizAigws92ABFmABFmABBqyegNu66QkwYMCAAQM2ZAmwAAMWYAEWYAEWYAEGLMACLMBKAbzXUV8FGDBgwIABC7AAC7AAAwYMGDBgwIAFWIAFGLAHfw/+AizAAizAAizAAgxYfQBbgZZ3iRpgwIABKzewTNECLMACLMACDFiABViABViABbjTbthbfxvbPFKDAAAAAElFTkSuQmCC";

/** The composer with one staged photo, to inspect the thumbnail's expand mark. */
export const StagedPhoto: Story = {
  name: "Staged photo thumbnail",
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full items-end bg-m1-canvas text-m1-ink">
      <div className="mx-auto w-full max-w-[720px] p-4">
        <M1Composer
          value="What does this invoice say?"
          onChange={() => {}}
          onSubmit={() => {}}
          onStop={() => {}}
          inFlight={false}
          canSend
          verifying={false}
          trustSurface={trustSurface({
            ...initialTrustState,
            status: "verified",
            digestTrust: "match"
          })}
          trustOpen={false}
          onToggleTrust={() => {}}
          onRetryTrust={() => {}}
          onAcceptTrust={() => {}}
          onOpenTrustDetails={() => {}}
          now={new Date("2026-10-14T09:00:00Z")}
          initialPhotos={[
            {
              id: "photo-1",
              name: "invoice.png",
              type: "image/png",
              size: 327,
              data: SENT_PHOTO_PNG
            }
          ]}
        />
      </div>
    </div>
  )
};

/** A sent prompt with two local photos, to inspect the thumbnails' expand marks. */
export const SentPhotos: Story = {
  name: "Sent photo thumbnails",
  render: () => <SentPhotosStage />
};

function SentPhotosStage() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    void saveMessagePhotos("story-photo-message", [
      { id: "photo-1", name: "invoice.png", type: "image/png", size: 327, data: SENT_PHOTO_PNG },
      { id: "photo-2", name: "receipt.png", type: "image/png", size: 327, data: SENT_PHOTO_PNG }
    ]).then(() => setReady(true));
  }, []);

  return (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas p-6 text-m1-ink">
      {ready ? (
        <div className="w-full max-w-[640px]">
          <M1UserMessage
            messageId="story-photo-message"
            text="Check the totals on these two."
            writeText={async () => {}}
          />
        </div>
      ) : null}
    </div>
  );
}
