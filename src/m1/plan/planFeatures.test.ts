import { expect, test } from "bun:test";
import {
  countDistinctModels,
  planModelsHeadline,
  usageDetail,
  usageHeadline,
  usageLevel
} from "./planFeatures";

test("model headlines only say All when the distinct catalog count is covered", () => {
  expect(planModelsHeadline(1, 1)).toBe("All 1 model");
  expect(planModelsHeadline(1, 6)).toBe("1 model");
  expect(planModelsHeadline(4, 6)).toBe("4 models");
  expect(planModelsHeadline(6, 6)).toBe("All 6 models");
});

test("distinct model count unions overlapping and disjoint plan lists", () => {
  expect(countDistinctModels([["A"], ["A", "B"], ["B", "C"]])).toBe(3);
  expect(
    countDistinctModels([
      ["A", "B"],
      ["C", "D"]
    ])
  ).toBe(4);
  expect(countDistinctModels([])).toBe(0);
});

test("usage copy and bars come from the server multiplier", () => {
  expect(usageHeadline(1)).toBe("Starter usage");
  expect(usageHeadline(20)).toBe("20× more usage");
  expect(usageDetail(1)).toContain("light monthly allowance");
  expect(usageDetail(80)).toBe("80× the monthly usage allowance of Free.");
  expect(usageLevel(1, [1, 20, 80, 240])).toBe(1);
  expect(usageLevel(20, [1, 20, 80, 240])).toBe(2);
  expect(usageLevel(80, [1, 20, 80, 240])).toBe(3);
  expect(usageLevel(240, [1, 20, 80, 240])).toBe(4);
  expect(usageLevel(20, [20])).toBe(4);
  expect(usageLevel(99, [1, 20])).toBe(1);
});
