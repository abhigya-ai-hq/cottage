import { expect, test } from "bun:test";
import { projectNameFromFolder } from "./folderName";

test("names a project from the folder's last segment", () => {
  expect(projectNameFromFolder("/Projects/pilot-renewal")).toBe("pilot-renewal");
  expect(projectNameFromFolder("/Projects/pilot-renewal/")).toBe("pilot-renewal");
  expect(projectNameFromFolder("C:\\Work\\Atlas")).toBe("Atlas");
});

test("falls back when the path names no folder", () => {
  expect(projectNameFromFolder("")).toBe("New project");
  expect(projectNameFromFolder("/")).toBe("New project");
  expect(projectNameFromFolder("   ")).toBe("New project");
});
