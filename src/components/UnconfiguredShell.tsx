import type { MouseEvent } from "react";
import { AuthPageLayout } from "@/components/AuthPageLayout";
import { M1Button } from "@/m1/ui/M1Button";
import { MARKETING_DOWNLOADS_URL } from "@/config/domains";
import { openExternalUrl } from "@/utils/openUrl";
import { isTauri } from "@/utils/platform";

function openDownloads(event: MouseEvent<HTMLAnchorElement>): void {
  try {
    if (!isTauri()) return;
  } catch {
    return;
  }
  event.preventDefault();
  void openExternalUrl(MARKETING_DOWNLOADS_URL);
}

export function UnconfiguredShell({
  m1ProxyMissing = false,
  nativeAuthUnsupported = false
}: {
  m1ProxyMissing?: boolean;
  nativeAuthUnsupported?: boolean;
} = {}) {
  const title = nativeAuthUnsupported
    ? "Sign-in isn't available"
    : m1ProxyMissing
      ? "This version of Cottage can't connect"
      : "This version of Cottage can't chat";

  const line = nativeAuthUnsupported
    ? "Use the current Cottage app."
    : m1ProxyMissing
      ? "Download the latest Cottage and try again."
      : "Download the latest Cottage.";

  return (
    <AuthPageLayout width="unconfigured" title={title} description={line}>
      <M1Button asChild size="lg" className="w-full">
        <a href={MARKETING_DOWNLOADS_URL} onClick={openDownloads} target="_blank" rel="noreferrer">
          Download
        </a>
      </M1Button>
    </AuthPageLayout>
  );
}
