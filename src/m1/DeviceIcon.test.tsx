import { expect, test } from "bun:test";
import { create } from "react-test-renderer";
import { DeviceIcon } from "./DeviceIcon";

const icons = [
  ["phone", "smartphone"],
  ["tablet", "tablet"],
  ["laptop", "laptop"],
  ["desktop", "monitor"],
  ["server", "server"],
  ["unknown", "monitor-smartphone"]
] as const;

for (const [formFactor, lucideName] of icons) {
  test(`renders the ${formFactor} icon`, () => {
    const tree = create(<DeviceIcon formFactor={formFactor} />);
    const svg = tree.root.findByType("svg");
    expect(svg.props["data-device-icon"]).toBe(formFactor);
    expect(svg.props["aria-hidden"]).toBe("true");
    expect(String(svg.props.className)).toContain(`lucide-${lucideName}`);
  });
}
