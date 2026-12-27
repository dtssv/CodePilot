// Optional isolated profile root for packaged-app smoke/acceptance runs.
// Must be imported before hostState/settings resolve app.getPath("userData").
import { app } from "electron";

const override = process.env.CODEPILOT_DESKTOP_USER_DATA?.trim();
if (override) app.setPath("userData", override);
