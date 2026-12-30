import { describe, expect, it } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import {
  EXTERNAL_LINK_COPY,
  EXTERNAL_LINK_NO_HOST_COPY,
  externalLinkHost,
  useExternalLinkHandler
} from "@/utils/externalLink";
import { waitForPlatform } from "@/utils/platform";
import { isOpenableUrl, openExternalUrl } from "@/utils/openUrl";
import { ExternalLinkDialog, ExternalLinkPrompt } from "./ExternalLinkPrompt";

function visibleText(instance: ReactTestInstance): string {
  // Concatenated, not joined: this mirrors what the DOM shows, where two
  // adjacent text nodes have no separator between them.
  return instance.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join("");
}

/** Installs the only part of `window` the open path reads, and returns a restore. */
function stubWindow(open: (...args: string[]) => unknown): () => void {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = { open };
  return () => {
    if (previous === undefined) Reflect.deleteProperty(globals, "window");
    else globals.window = previous;
  };
}

function renderDialog(url: string, opened: string[] = []): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <ExternalLinkDialog
        url={url}
        onOpenChange={(open) => {
          if (!open) opened.push("closed");
        }}
        onConfirm={() => opened.push("confirmed")}
      />
    );
  });
  return root;
}

describe("externalLinkHost", () => {
  it("names the authority the browser will actually dial", () => {
    expect(externalLinkHost("https://example.test/guide")).toBe("example.test");
    expect(externalLinkHost("http://example.test")).toBe("example.test");
    // A non-default port is part of the authority, so it is part of the name.
    expect(externalLinkHost("https://example.test:8443/guide")).toBe("example.test:8443");
  });

  it("never mistakes a credential for the host", () => {
    // This reads as one site and goes to another. The question names the one
    // that will be contacted; the full address sits underneath it.
    expect(externalLinkHost("https://cottage.ai@evil.test/guide")).toBe("evil.test");
    expect(externalLinkHost("https://cottage.ai:secret@evil.test/guide")).toBe("evil.test");
  });

  it("keeps an internationalised name in the ASCII form that gets dialled", () => {
    // Decoding punycode back into the Unicode name is exactly how a homograph
    // becomes indistinguishable in a confirmation.
    expect(externalLinkHost("https://xn--80ak6aa92e.test/guide")).toBe("xn--80ak6aa92e.test");
  });

  it("has no host to name for a non-web address or an unparseable string", () => {
    expect(externalLinkHost("mailto:support@cottage.ai")).toBeNull();
    expect(externalLinkHost("tel:+10000000000")).toBeNull();
    expect(externalLinkHost("javascript:alert(1)")).toBeNull();
    expect(externalLinkHost("not a url")).toBeNull();
  });
});

describe("ExternalLinkDialog", () => {
  it("names the exact host and shows the whole address", () => {
    const root = renderDialog("https://cottage.ai@evil.test/guide?q=1");
    const destination = root.root.findByProps({ "data-testid": "m1-external-link-destination" });
    const address = root.root.findByProps({ "data-testid": "m1-external-link-address" });

    const said = visibleText(destination).replace(/\s+/g, " ").trim();
    expect(said).toContain("This link goes to evil.test.");
    expect(said).not.toContain("cottage.ai");
    expect(said).toContain("outside this conversation");
    expect(visibleText(address).trim()).toBe("https://cottage.ai@evil.test/guide?q=1");
    // The host sentence is the dialog's accessible description, not decoration
    // beside it: a screen reader must hear which host it is being asked about.
    const panel = root.root.findByProps({ "data-testid": "m1-external-link" });
    expect(destination.props.id).toBeTruthy();
    expect(panel.props["aria-describedby"]).toBe(destination.props.id);
    expect(visibleText(root.root.findByProps({ "data-testid": "m1-external-link" }))).toContain(
      EXTERNAL_LINK_COPY.addressLabel
    );
    act(() => root.unmount());
  });

  it("says an app will open when the address has no host to name", () => {
    const root = renderDialog("mailto:support@cottage.ai");
    const destination = root.root.findByProps({ "data-testid": "m1-external-link-destination" });
    const address = root.root.findByProps({ "data-testid": "m1-external-link-address" });

    expect(visibleText(destination).trim()).toBe(EXTERNAL_LINK_NO_HOST_COPY);
    expect(visibleText(address).trim()).toBe("mailto:support@cottage.ai");
    act(() => root.unmount());
  });

  it("opens only from its own control, and cancelling reports a close", () => {
    const opened: string[] = [];
    const root = renderDialog("https://evil.test/guide", opened);

    act(() => root.root.findByProps({ "data-testid": "m1-external-link-open" }).props.onClick());
    expect(opened).toEqual(["confirmed"]);

    act(() => root.root.findByProps({ "data-testid": "m1-external-link-cancel" }).props.onClick());
    expect(opened).toEqual(["confirmed", "closed"]);
    act(() => root.unmount());
  });

  it("keeps its last address while the sheet plays its exit", () => {
    const opened: string[] = [];
    const root = renderDialog("https://evil.test/guide", opened);
    act(() => root.root.findByProps({ "data-testid": "m1-external-link-cancel" }).props.onClick());

    // The panel is still mounted for one exit step; an empty dialog fading out
    // would flash a blank question.
    act(() => {
      root.update(<ExternalLinkDialog url={null} onOpenChange={() => {}} onConfirm={() => {}} />);
    });
    expect(visibleText(root.root.findByProps({ "data-testid": "m1-external-link" }))).toContain(
      "https://evil.test/guide"
    );
    act(() => root.unmount());
  });
});

describe("isOpenableUrl", () => {
  it("accepts only the schemes the app hands off", () => {
    expect(isOpenableUrl("https://example.test/guide")).toBe(true);
    expect(isOpenableUrl("http://example.test/guide")).toBe(true);
    expect(isOpenableUrl("mailto:support@cottage.ai")).toBe(true);
    expect(isOpenableUrl("tel:+10000000000")).toBe(true);
    expect(isOpenableUrl("javascript:alert(1)")).toBe(false);
    expect(isOpenableUrl("data:text/html,hello")).toBe(false);
    expect(isOpenableUrl("file:///etc/passwd")).toBe(false);
    expect(isOpenableUrl("not a url")).toBe(false);
  });

  it("never reaches window.open for a scheme it refuses", async () => {
    await waitForPlatform();
    const attempts: string[][] = [];
    const restoreWindow = stubWindow((...args) => {
      attempts.push(args);
      return {};
    });

    try {
      expect(await openExternalUrl("javascript:alert(1)")).toBe(false);
      expect(attempts).toHaveLength(0);
    } finally {
      restoreWindow();
    }
  });
});

describe("ExternalLinkPrompt", () => {
  function RequestLink({
    testId,
    url,
    trigger = null
  }: {
    testId: string;
    url: string;
    trigger?: HTMLElement | null;
  }) {
    const request = useExternalLinkHandler();
    return (
      <button type="button" data-testid={testId} onClick={() => request?.(url, trigger)}>
        press
      </button>
    );
  }

  it("keeps the address and says so when the browser blocks the popup", async () => {
    await waitForPlatform();
    const restoreWindow = stubWindow(() => null);
    let root!: ReactTestRenderer;

    try {
      await act(async () => {
        root = create(
          <ExternalLinkPrompt>
            <RequestLink testId="request-link" url="https://example.test/guide" />
          </ExternalLinkPrompt>
        );
      });

      await act(async () => {
        root.root.findByProps({ "data-testid": "request-link" }).props.onClick();
      });
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-external-link-open" }).props.onClick();
      });

      // The question stays open with the address still in it, and the live
      // region says what happened instead of failing silently.
      const address = root.root.findByProps({ "data-testid": "m1-external-link-address" });
      expect(visibleText(address).trim()).toBe("https://example.test/guide");
      const status = root.root.findByProps({ "data-testid": "m1-external-link-status" });
      expect(status.props.role).toBe("status");
      expect(visibleText(status)).toBe(EXTERNAL_LINK_COPY.blocked);
    } finally {
      act(() => root.unmount());
      restoreWindow();
    }
  });

  it("returns focus to the link that opened the question, not a later one", async () => {
    const focused: string[] = [];
    const trigger = (name: string) =>
      ({
        isConnected: true,
        focus: () => focused.push(name)
      }) as unknown as HTMLElement;

    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <ExternalLinkPrompt>
          <RequestLink
            testId="first-link"
            url="https://one.test/guide"
            trigger={trigger("first")}
          />
          <RequestLink
            testId="second-link"
            url="https://two.test/guide"
            trigger={trigger("second")}
          />
        </ExternalLinkPrompt>
      );
    });

    try {
      await act(async () => {
        root.root.findByProps({ "data-testid": "first-link" }).props.onClick();
      });
      // A second press while the question is open is ignored, including its
      // trigger: the reader is still answering the first one.
      await act(async () => {
        root.root.findByProps({ "data-testid": "second-link" }).props.onClick();
      });
      const address = root.root.findByProps({ "data-testid": "m1-external-link-address" });
      expect(visibleText(address).trim()).toBe("https://one.test/guide");

      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-external-link-cancel" }).props.onClick();
      });
      expect(focused).toEqual(["first"]);
    } finally {
      act(() => root.unmount());
    }
  });
});
