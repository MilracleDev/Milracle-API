/* eslint-env node */

/**
 * Production-safe logger that only outputs in development/non-production environments
 * Keeps console.error and console.warn for actual errors
 */

const isProduction = process.env.NODE_ENV === 'production';

export const logger = {
  info: (...args) => {
    if (!isProduction) {
      console.info(...args);
    }
  },
  
  log: (...args) => {
    if (!isProduction) {
      console.log(...args);
    }
  },
  
  // Always show errors and warnings in all environments
  error: (...args) => {
    console.error(...args);
  },
  
  warn: (...args) => {
    console.warn(...args);
  }
};

export default logger;
