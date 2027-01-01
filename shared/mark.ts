/**
 * The split logo, as outlines. Everything sits on a 4-unit grid with 12-unit strokes, so at a
 * quarter size (the mark 15px tall, the wordmark 25px) every edge lands on a whole pixel.
 * In each, `ink` takes the text colour and `accent` the amber of --mark.
 */

/** The mark: an s made of one shape used twice, the second turned half way round. Two equal shares. */
export const MARK = {
  w: 52,
  h: 60,
  ink: "M0 0h52v12H12v12h12v12H0z",
  accent: "M52 60H0V48h40V36H28V24h24z",
};

/** The wordmark: sp and it are equally wide, and the l, a cursor, splits them. */
export const WORDMARK = {
  w: 212,
  h: 100,
  ink:
    "M0 20h40v12H12v12h28v36H0V68h28V56H0z" + // s
    "M48 20h40v60H60v20H48zM60 32v36h16V32z" + // p
    "M128 20h24v48h12v12h-40V68h16V32h-12zM140 0h12v12h-12z" + // i
    "M180 0h12v20h20v12h-20v36h20v12h-32V32h-8V20h8z", // t
  accent: "M100 0h12v100h-12z", // l
};

/** The colours outside the app: on a dark page, on a light page, and on the amber icon. */
export const MARK_COLORS = {
  dark: { ink: "#e7e4da", accent: "#e3b55b" },
  light: { ink: "#1c1c1a", accent: "#b87a14" },
  tile: { bg: "#e3b55b", ink: "#16130b", accent: "#fff8ea" },
};
