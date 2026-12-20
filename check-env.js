#!/usr/bin/env node

/**
 * 环境变量检查脚本
 * 用于诊断 DeepHPO 的 API 配置问题
 * 注意：不输出任何密钥内容（仅输出是否已配置及长度）
 */

const fs = require('fs');
const path = require('path');

console.log('🔍 DeepHPO 环境变量检查工具\n');
console.log('='.repeat(50));

const envLocalPath = path.join(__dirname, '.env.local');
const envPath = path.join(__dirname, '.env');
const envLocalExists = fs.existsSync(envLocalPath);
const envExists = fs.existsSync(envPath);

console.log('\n📝 文件检查:');
console.log(`  .env.local 文件: ${envLocalExists ? '✅ 存在 (推荐)' : '❌ 不存在'}`);
console.log(`  .env 文件: ${envExists ? '✅ 存在' : '❌ 不存在'}`);

if (!envLocalExists && !envExists) {
  console.log('\n❌ 错误: .env.local 和 .env 文件都不存在！');
  console.log('\n解决方案:');
  console.log('  1. 复制模板文件:');
  console.log('     Copy-Item .env.local.self .env.local  # 推荐');
  console.log('  2. 编辑 .env.local 文件，填入你的 API Key');
  console.log('  3. 重新运行此脚本验证');
  process.exit(1);
}

if (envExists && !envLocalExists) {
  console.log('\n⚠️  警告: 仅找到 .env 文件，建议使用 .env.local');
  console.log('  原因: .env.local 优先级高于 .env 与部分系统环境变量');
}

const targetEnvPath = envLocalExists ? envLocalPath : envPath;
const envContent = fs.readFileSync(targetEnvPath, 'utf-8');
console.log(`\n正在检查: ${path.basename(targetEnvPath)}`);

const envVars = {};
envContent.split('\n').forEach(line => {
  const trimmed = line.trim();
  if (trimmed && !trimmed.startsWith('#')) {
    const separator = trimmed.indexOf('=');
    if (separator > 0) {
      const key = trimmed.slice(0, separator).trim();
      let val = trimmed.slice(separator + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1).trim();
      }
      envVars[key] = val;
    }
  }
});

console.log('\n🔑 环境变量检查:');

const requiredVars = {
  API_KEY: 'API密钥',
  API_URL: 'API端点',
  MODEL: '模型名称',
};

let hasErrors = false;

Object.entries(requiredVars).forEach(([key, description]) => {
  const value = envVars[key];
  const configured = Boolean(value);

  if (configured) {
    // 仅显示长度，绝不显示密钥片段
    const detail = key === 'API_KEY'
      ? `已配置 (长度 ${value.length})`
      : key === 'API_URL'
        ? value
        : value;
    console.log(`  ✅ ${description} (${key}): ${detail}`);
  } else {
    hasErrors = true;
    console.log(`  ❌ ${description} (${key}): 未配置`);
  }
});

if (envVars.API_URL) {
  const url = envVars.API_URL;
  const isValid = /^https?:\/\//.test(url);
  console.log('\n🌐 API URL验证:');
  console.log(`  ${isValid ? '✅' : '❌'} 协议: ${isValid ? '正确' : '错误（必须以 http:// 或 https:// 开头）'}`);
  if (isValid && url.startsWith('http://')) {
    console.log('  ⚠️  提示: 建议使用 https，避免密钥明文传输');
  }
  if (url.endsWith('/v1/messages')) {
    console.log('  ℹ️  提示: 应以基础地址结尾（如 https://api.deepseek.com/anthropic），程序会自动拼接 /v1/messages');
  }
}

// 系统环境变量优先级检查（不输出内容）
console.log('\n⚠️  系统环境变量检查:');
if (process.env.API_KEY) {
  console.log('  ⚠️  检测到系统环境变量 API_KEY（已配置）');
  if (envVars.API_KEY && envVars.API_KEY !== process.env.API_KEY) {
    console.log('  ❌ 警告: 系统环境变量与文件中的值不同！');
    console.log('  说明: 进程环境变量优先级更高，会覆盖 .env 文件中的值');
  }
} else {
  console.log('  ✅ 未检测到系统环境变量冲突');
}

console.log('\n💡 建议:');
if (hasErrors) {
  console.log('  ❌ 配置不完整，请完善环境变量文件');
  console.log('\n  示例配置:');
  console.log('  API_KEY=sk-your-api-key-here');
  console.log('  API_URL=https://api.deepseek.com/anthropic');
  console.log('  MODEL=deepseek-v4-pro');
  console.log('  ENABLE_LOG=false');
} else {
  console.log('  ✅ 配置看起来正确！');
  console.log('\n  下一步:');
  console.log('  1. 启动或重启服务（修改环境变量后必须重启）');
  console.log('  2. 访问首页，切换到 LLM 模式测试');
  console.log('\n  ⚠️  安全提示: 线上部署务必设置 ENABLE_LOG=false，');
  console.log('     并配置 RATE_LIMIT_PER_MINUTE 限制请求频率。');
}

console.log('\n' + '='.repeat(50));
console.log('检查完成！\n');

if (hasErrors) {
  process.exit(1);
}
