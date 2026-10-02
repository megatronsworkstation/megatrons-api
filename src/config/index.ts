import rawConfig from '../../megatron.config.js';
import { parseAppConfig } from './app-config.js';

export const config = parseAppConfig(rawConfig);
export type { AppConfig, Weekday } from './app-config.js';
