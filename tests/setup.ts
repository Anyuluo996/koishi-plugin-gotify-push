/**
 * Jest 测试环境设置
 */
import { jest } from '@jest/globals'

// 设置测试超时
jest.setTimeout(10000)

// Mock console 方法以减少测试输出噪音
global.console = {
  ...console,
  log: jest.fn() as any,
  info: jest.fn() as any,
  debug: jest.fn() as any,
}

// 设置测试环境变量
process.env.NODE_ENV = 'test'
