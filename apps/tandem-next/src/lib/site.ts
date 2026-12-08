/* Site-wide constants. Every link and command the page repeats lives here once,
   so a rename (package, repo, install command) is a one-line edit. */

export const SITE_URL = "https://tdmcli.dev";

export const REPO_URL = "https://github.com/jaximus808/tandem";
export const RELEASES_URL = `${REPO_URL}/releases`;
export const NPM_URL = "https://www.npmjs.com/package/tdmcli";
export const AUTHOR_URL = "https://www.jaxonp.com/";

/** The one-line install: registers the MCP server in Claude Code (user scope),
 *  starts the local Tandem server, opens the board. */
export const SETUP_CMD = "npx -y tdmcli setup";

/** The board in the terminal you are in, with nothing installed globally. */
export const PANE_CMD = "npx -y tdmcli pane";

/** Puts `tdmcli` and `tdm` on the PATH. */
export const GLOBAL_INSTALL_CMD = "npm install -g tdmcli";

/** Lauren Tan, "All Code Is Slop (Except Mine)", AI Engineer: the talk the landing page's "Stop shipping slop" section cites. */
export const TALK_URL = "https://www.youtube.com/watch?v=O_zcc6Xl12g";

/** The link preview picture, on every page: the landing page's own hero, taken by
   scripts/og-image.mjs. */
export const LINK_PREVIEW = {
  url: "/link-preview.png",
  width: 1200,
  height: 630,
  alt: "Trust the code agents write. Agents write code faster than you can read it. Tandem checks every commit by script before it lands, and keeps the result as proof. The command npx -y tdmcli setup, beside the Tandem mark drawn in pixels: a pole from a white ring to an orange goal, with small agents on two routes around it.",
};
