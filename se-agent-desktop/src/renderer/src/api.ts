import type { DesktopApi } from "@shared/types";
import { createWebApi } from "./web-api";

export const api: DesktopApi = window.desktop ?? createWebApi();
export const isElectron = Boolean(window.desktop);
