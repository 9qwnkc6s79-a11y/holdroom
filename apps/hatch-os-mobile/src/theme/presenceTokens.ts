// Light messenger. Replaces Presence v4 dark-only. Violet accent is #6B4FD8, not the blue colorway.

export const presenceTheme = {
  mode: "light" as const,

  colors: {
    bg: "#FBFBFD",
    surface: "#FFFFFF",
    surfaceInput: "#FFFFFF",
    surfaceButton: "#F2F1F8",
    surfaceRaised: "#FFFFFF",
    avatarBg: "#ECECF2",
    denyBg: "#FFFFFF",
    micBg: "#F2F1F8",
    dockActiveBg: "#E4E2F1",
    bubbleUser: "#6B4FD8",
    switchOff: "#E3E3EB",

    lineSubtle: "#E3E3EB",
    lineProgress: "#E3E3EB",
    line: "#E3E3EB",
    lineSearch: "#E3E3EB",
    lineCard: "#E3E3EB",
    lineInput: "#D4D4DE",
    lineInputFocus: "#6B4FD8",
    lineAvatar: "transparent",
    lineStrong: "#D4D4DE",

    fg: "#17171C",
    fgSecondary: "#3B3B45",
    fgBody: "#3B3B45",
    muted: "#6A6A78",
    dockInactive: "#6A6A78",
    dim: "#6A6A78",

    blueCore: "#D9DBFC",
    blueSky: "#6B4FD8",
    blueSoft: "#EEEAFC",
    blueMid: "#6B4FD8",
    blueDeep: "#5B47C8",
    blueEdge: "#EEEAFC",
    blueButton: "#6B4FD8",
    white: "#FFFFFF",

    amber: "#B45309",
    amberSoft: "#8F520C",

    progressTrack: "#F7F7F8",
    assistantBubble: "#F0F0F0",
  },

  typography: {
    greeting: { fontSize: 32, lineHeight: 34.5, fontWeight: "500" as const, letterSpacing: -0.96 },
    pageTitle: { fontSize: 30, lineHeight: 33, fontWeight: "500" as const, letterSpacing: -0.9 },
    signInTitle: { fontSize: 28, lineHeight: 31, fontWeight: "500" as const, letterSpacing: -0.84 },
    transcript: { fontSize: 22, lineHeight: 31, fontWeight: "400" as const, letterSpacing: -0.44 },
    splashMark: { fontSize: 21, lineHeight: 25, fontWeight: "600" as const, letterSpacing: -0.52 },
    headerBrand: { fontSize: 16, lineHeight: 20, fontWeight: "600" as const, letterSpacing: -0.32 },
    cardHeading: { fontSize: 16, lineHeight: 21, fontWeight: "600" as const, letterSpacing: -0.32 },
    inputText: { fontSize: 15.5, lineHeight: 21, fontWeight: "400" as const, letterSpacing: -0.15 },
    ctaLabel: { fontSize: 15.5, lineHeight: 20, fontWeight: "600" as const, letterSpacing: -0.15 },
    rowTitle: { fontSize: 15, lineHeight: 20, fontWeight: "600" as const, letterSpacing: -0.22 },
    body: { fontSize: 14.5, lineHeight: 21, fontWeight: "400" as const, letterSpacing: 0 },
    subcopy: { fontSize: 14, lineHeight: 19.5, fontWeight: "400" as const, letterSpacing: 0 },
    cardSubcopy: { fontSize: 13.5, lineHeight: 19, fontWeight: "400" as const, letterSpacing: 0 },
    statusLine: { fontSize: 13, lineHeight: 17, fontWeight: "400" as const, letterSpacing: 0 },
    metaLabel: { fontSize: 12.5, lineHeight: 17, fontWeight: "500" as const, letterSpacing: 0 },
    dockLabel: { fontSize: 12.5, lineHeight: 16, fontWeight: "500" as const, letterSpacing: 0 },
    timestamp: { fontSize: 12, lineHeight: 16, fontWeight: "400" as const, letterSpacing: 0 },
  },

  spacing: {
    xxs: 2,
    xs: 4,
    sm: 8,
    md: 12,
    base: 14,
    lg: 16,
    xl: 20,
    xxl: 24,
    xxxl: 28,
  },

  radii: {
    pill: 99,
    card: 16,
    cardCompact: 14,
    squircle: 13,
    control: 12,
    inset: 10,
    diamond: 9,
    rule: 2,
  },

  touchTargetMin: 44,
} as const;

export const colors = presenceTheme.colors;
export const type = presenceTheme.typography;
export const radii = presenceTheme.radii;
