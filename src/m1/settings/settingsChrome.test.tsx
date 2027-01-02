import { describe, expect, test } from "bun:test";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { Panel } from "./settingsChrome";

type JsonNode = {
  type: string;
  props: Record<string, unknown>;
  children: Array<JsonNode | string> | null;
};

function NullRow() {
  return null;
}

describe("the Panel row wrapper", () => {
  test("collapses a row whose component renders nothing", () => {
    const root: ReactTestRenderer = create(
      <Panel>
        <span>Visible</span>
        <NullRow />
      </Panel>
    );

    const panel = root.toJSON() as JsonNode;
    const rows = (panel.children ?? []) as JsonNode[];

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(String(row.props.className).split(" ")).toContain("empty:hidden");
    }

    const visible = rows[0]?.children?.[0] as JsonNode;
    expect(visible.children).toEqual(["Visible"]);
    expect(rows[1]?.children).toBeNull();
  });
});
