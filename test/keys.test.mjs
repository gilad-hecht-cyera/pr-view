import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { firstInView, move } from "../assets/keys.js";

const box = (group, col, row, { width = 100, height = 50 } = {}) => ({
  left: col * (width + 10),
  right: col * (width + 10) + width,
  top: group * 1000 + row * (height + 10),
  bottom: group * 1000 + row * (height + 10) + height,
  group,
});

describe("move", () => {
  const lane = [box(0, 0, 0), box(0, 0, 1), box(0, 1, 0), box(0, 3, 0), box(0, 3, 1), box(0, 3, 2)];
  const below = [box(1, 1, 0), box(1, 2, 0), box(1, 2, 1)];
  const boxes = [...lane, ...below];

  it("goes down and up within a column", () => {
    assert.equal(move(boxes, 0, "down"), 1);
    assert.equal(move(boxes, 1, "up"), 0);
    assert.equal(move(boxes, 3, "down"), 4);
  });

  it("goes to the nearest column of the next group past the end of a column", () => {
    assert.equal(move(boxes, 1, "down"), 6);
    assert.equal(move(boxes, 5, "down"), 7);
  });

  it("lands on the bottom of the nearest column of the previous group going up", () => {
    assert.equal(move(boxes, 6, "up"), 2);
    assert.equal(move(boxes, 8, "up"), 7);
    assert.equal(move([box(0, 0, 0), box(0, 0, 1), box(1, 0, 0)], 2, "up"), 1);
  });

  it("goes left and right to the nearest column with cards, nearest row first", () => {
    assert.equal(move(boxes, 1, "right"), 2);
    assert.equal(move(boxes, 2, "right"), 3);
    assert.equal(move(boxes, 5, "left"), 2);
    assert.equal(move(boxes, 4, "left"), 2);
  });

  it("stays in the group going left or right", () => {
    assert.equal(move(boxes, 3, "right"), 3);
    assert.equal(move(boxes, 6, "left"), 6);
    assert.equal(move(boxes, 8, "right"), 8);
  });

  it("stays put at the edges of the board", () => {
    assert.equal(move(boxes, 0, "up"), 0);
    assert.equal(move(boxes, 8, "down"), 8);
    assert.equal(move([box(0, 0, 0)], 0, "down"), 0);
  });

  it("walks a list of full-width rows", () => {
    const rows = [box(0, 0, 0), box(1, 0, 0, { width: 400 }), box(1, 0, 1, { width: 400 })];
    assert.equal(move(rows, 0, "down"), 1);
    assert.equal(move(rows, 1, "down"), 2);
    assert.equal(move(rows, 2, "up"), 1);
    assert.equal(move(rows, 1, "up"), 0);
  });

  it("keeps to the column in a wrapped grid", () => {
    const grid = [box(0, 0, 0), box(0, 1, 0), box(0, 0, 1)];
    assert.equal(move(grid, 0, "down"), 2);
    assert.equal(move(grid, 1, "down"), 1);
    assert.equal(move(grid, 2, "right"), 1);
    assert.equal(move(grid, 0, "right"), 1);
  });
});

describe("firstInView", () => {
  const boxes = [box(0, 0, 0), box(0, 0, 1), box(0, 0, 2)];

  it("picks the first item that shows below the header", () => {
    assert.equal(firstInView(boxes, 0, 800), 0);
    assert.equal(firstInView(boxes, 55, 800), 1);
  });

  it("falls back to the first item when none shows", () => {
    assert.equal(firstInView(boxes, 5000, 6000), 0);
  });
});
