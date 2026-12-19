import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_PROMPT } from './views.js';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.OCTA_DATA_DIR || path.join(ROOT_DIR, 'data');
export const STAGING_DIR = path.join(DATA_DIR, 'staging');

export const DEFAULT_SETTINGS = {
  model: 'qwen-image-3.0',
  baseUrl: 'https://dashscope.aliyuncs.com',
  size: '1024*1024',
  submitRpm: 20,
  maxInflight: 10,
  pollRps: 5,
  pollIntervalMs: 4000,
  maxRetries: 3,
  remoteTimeoutMinutes: 60,
  minFreeGb: 20,
  basePrompt: DEFAULT_BASE_PROMPT,
  negativePrompt: '低清晰度，模糊，变形，多余服装，多余袖子，错误文字，水印，模特，人体，衣架，拼图，多视角并列，边缘裁切',
  promptExtend: true,
  enableThinking: false,
  watermark: false,
  queuePaused: false,
};

export const PUBLIC_SETTING_KEYS = [
  'model', 'baseUrl', 'size', 'submitRpm', 'maxInflight', 'pollRps',
  'pollIntervalMs', 'maxRetries', 'remoteTimeoutMinutes', 'minFreeGb', 'basePrompt', 'negativePrompt',
  'promptExtend', 'enableThinking', 'watermark', 'queuePaused',
];
