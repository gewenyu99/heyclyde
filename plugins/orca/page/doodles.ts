// The desk's own things, drawn with the pen: the spike the pickup pile sits on, and the trash.
import { svg } from "./dom.ts";

const draw = (name: string, box: string, ...paths: [string, string?][]) =>
  svg("svg", { class: `doodle ${name}`, viewBox: box, "aria-hidden": "true" }, ...paths.map(([d, c]) => svg("path", { d, class: c })));

/** The point above the top note. */
export const spikeTip = () => draw("tip", "0 0 20 44", ["M10.4 2C9.2 12 10.9 25 10 43"], ["M12 5C11.4 14 12.3 26 11.6 42", "thin"]);

/** The rod's end and the block it stands in. */
export const spikeFoot = () => draw("foot", "0 0 170 40",
  ["M12 17C16 6 152 5 158 16C160 21 159 28 156 31C132 40 40 40 15 32C11 29 10 22 12 17Z", "solid"],
  ["M12 17C15 27 154 28 158 16"], ["M85 0C85.6 6 84.6 11 85 17"], ["M78 17C80 20 91 20 93 16.6", "thin"], ["M34 31.5C56 35 88 36 116 34", "thin"]);

const BALLS: [string, string?][] = [
  ["M17 20L15 12L21 6L29 7L34 13L32 21Z", "ball"], ["M21 6L24 13L34 13M24 13L17 20", "thin"],
  ["M31 20L30 11L37 4L46 7L49 15L45 21Z", "ball"], ["M37 4L39 12L49 15M39 12L31 20", "thin"],
  ["M24 14L25 4L33 0L40 5L40 13L33 17Z", "ball"], ["M33 0L32 8L40 13M32 8L25 13", "thin"],
];
/** A wire bin. Up to three crumpled notes stick out of it. */
export const basket = (notes: number) => draw("basket", "0 -2 64 78",
  ["M9 20C11 13 53 12 55 19", "back"], ...BALLS.slice(0, Math.min(notes, 3) * 2),
  ["M9 20C11 27 53 28 55 19L48 69C42 75 22 75 17 69Z", "fill"], ["M9 20C11 27 53 28 55 19"], ["M9 20C11 38 14 55 17 69C24 75 41 75 48 69C51 53 53 36 55 19"],
  ["M20 25C22 41 25 57 27 73M32 26C32 42 32 58 33 73.4M44 25C42 41 40 57 38 73M12 38C25 43 41 43 52 37M14.6 54C26 59 39 59 49.6 53", "thin"]);
