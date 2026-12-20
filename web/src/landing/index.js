// The landing page (design A1). Order matters: globals, then shared helpers (window.T), then each section.
import "@fontsource/sora/400.css";
import "@fontsource/sora/500.css";
import "@fontsource/sora/600.css";
import "@fontsource/sora/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./landing.css";
import "./globals.js";
import "./shared.js";
import "./wall.js";
import "./story.js";
import "./ticket.js";
import "./day.js";
import "./exits.js";
import "./fees.js";
import "./lookup.js";
import { applyLinks } from "../links.js";
applyLinks();
