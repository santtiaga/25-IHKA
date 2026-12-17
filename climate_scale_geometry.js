'use strict';

// Original OEM-style rear temperature tick silhouette:
// interior marks are uniform 45-degree parallelograms, all with the same
// lean. The end marks retain their outside vertical edge. Adjacent polygons
// overlap in their nominal cells so the visible contour gap stays exactly 1px.
function temperatureTickPolygons(options) {
    const o = options || {};
    const left = Number(o.left), right = Number(o.right), top = Number(o.top);
    const count = Number(o.count), gap = o.gap == null ? 1 : Number(o.gap);
    const height = o.height == null ? 3 : Number(o.height);
    const skew = o.skew == null ? height : Number(o.skew);
    if (![left, right, top, count, gap, height, skew].every(Number.isFinite) ||
        right <= left || count < 2 || Math.floor(count) !== count ||
        gap < 0 || height <= 0 || skew < 0) {
        throw new RangeError('Invalid temperature tick geometry');
    }

    const totalWidth = right - left;
    const markWidth = (totalWidth - (count - 1) * (gap - skew)) / count;
    const step = markWidth + gap - skew;
    if (markWidth <= skew || step <= 0) {
        throw new RangeError('Temperature tick width must exceed its bevel');
    }

    return Array.from({ length: count }, (_, index) => {
        const x = left + index * step;
        const first = index === 0;
        const last = index === count - 1;
        const topLeft = first ? x : x + skew;
        const topRight = x + markWidth;
        const bottomLeft = x;
        const bottomRight = last ? x + markWidth : x + markWidth - skew;
        return [
            [topLeft, top],
            [topRight, top],
            [bottomRight, top + height],
            [bottomLeft, top + height]
        ];
    });
}

module.exports = { temperatureTickPolygons };
