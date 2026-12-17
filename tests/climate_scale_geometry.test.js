'use strict';
const assert = require('assert');
const { temperatureTickPolygons } = require('../climate_scale_geometry');

const near = (a, b, e = 1e-8) => assert.ok(Math.abs(a - b) <= e, `${a} != ${b}`);
const left = 112, right = 1010, top = 264, count = 25, gap = 1, height = 3, skew = 3;
const marks = temperatureTickPolygons({left, right, top, count, gap, height, skew});
assert.strictEqual(marks.length, count);

const markWidth = (right - left - (count - 1) * (gap - skew)) / count;
const step = markWidth + gap - skew;

// First and last marks retain their outward vertical edges.
near(marks[0][0][0], left);
near(marks[0][3][0], left);
near(marks[count - 1][1][0], right);
near(marks[count - 1][2][0], right);

// Every interior mark is the same 45-degree parallelogram, not a rectangle.
for (let i = 1; i < count - 1; i++) {
    const p = marks[i];
    near(p[0][0] - p[3][0], skew);
    near(p[1][0] - p[2][0], skew);
    near(p[0][1], top);
    near(p[3][1], top + height);
}

// Adjacent visible contours have a constant gap at both top and bottom.
// The nominal x-cells overlap to compensate for the diagonal bevel.
for (let i = 1; i < count; i++) {
    const prev = marks[i - 1], curr = marks[i];
    near(curr[0][0] - prev[1][0], gap);
    near(curr[3][0] - prev[2][0], gap);
    near(curr[0][0], left + i * step + skew);
}
near(marks[0][0][0], left);
near(marks[count - 1][1][0], right);
assert.throws(() => temperatureTickPolygons({left:0,right:10,top:0,count:1}), /Invalid/);
console.log('climate scale geometry tests: OK');
