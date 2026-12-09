"use strict";

const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("muchiDesktop", Object.freeze({
  isDesktopApp: true,
  platform: process.platform,
  arch: process.arch,
  version: "1.10.4",
}));
