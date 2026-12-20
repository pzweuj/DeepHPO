import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  const defaultModel =
    process.env.MODEL ||
    // 兼容旧配置（NEXT_PUBLIC_* 会进入前端 bundle，仅用于展示默认模型名）
    process.env.NEXT_PUBLIC_MODEL ||
    '';

  return NextResponse.json(
    { defaultModel },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
