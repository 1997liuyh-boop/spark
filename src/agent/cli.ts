#!/usr/bin/env node

import "dotenv/config";
import { program } from "../command.js";

// 解析 CLI 命令
program.parse();
