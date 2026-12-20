'use client';

import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
  type VisibilityState,
} from '@tanstack/react-table';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TableData } from '@/types/hpo';

interface TableProps {
  data: TableData[];
  isLoading?: boolean;
}

const PAGE_SIZE = 20;
const columnHelper = createColumnHelper<TableData>();

/** 导出单元格清洗：去换行/Tab，防止表格软件公式注入（含前导空白后的 =/+/-/@） */
export function sanitizeCell(value: unknown): string {
  const text = value == null ? '' : String(value);
  const normalized = text.replace(/[\t\r\n]+/g, ' ');
  return /^\s*[=+\-@]/.test(normalized) ? `'${normalized}` : normalized;
}

export default function Table({ data, isLoading }: TableProps) {
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({
    definition: false,
    definitionCn: false,
    confidence: false,
    remark: false,
  });
  const [showColumnMenu, setShowColumnMenu] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showColumnMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
        setShowColumnMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowColumnMenu(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showColumnMenu]);

  const columns = useMemo(() => [
    columnHelper.accessor('hpo', {
      header: 'HPO',
      cell: info => (
        <a
          href={`https://hpo.jax.org/browse/term/${info.getValue()}`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300"
        >
          {info.getValue()}
        </a>
      ),
    }),
    columnHelper.accessor('name', {
      header: 'Name',
      cell: info => info.getValue(),
    }),
    columnHelper.accessor('chineseName', {
      header: '名称',
      cell: info => info.getValue(),
      size: 200,
      minSize: 200,
    }),
    columnHelper.accessor('definition', {
      header: 'Description',
      cell: info => info.getValue(),
    }),
    columnHelper.accessor('definitionCn', {
      header: '描述',
      cell: info => info.getValue(),
    }),
    columnHelper.accessor('confidence', {
      header: '置信度',
      cell: info => info.getValue(),
    }),
    columnHelper.accessor('remark', {
      header: '备注',
      cell: info => info.getValue() || '-',
    }),
  ], []);

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: {
      pagination: { pageSize: PAGE_SIZE },
    },
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
  });

  const rows = table.getRowModel().rows;
  const visibleColumnCount = table.getVisibleLeafColumns().length;
  const isInitialPlaceholder =
    data.length === 0 || (data.length === 1 && data[0]?.remark === '等待查询');
  const showLoadingRow = Boolean(isLoading) && isInitialPlaceholder;

  const handleExport = useCallback(() => {
    const header = 'HPO\tName\t名称\tDescription\t描述\t置信度\t备注';
    const rowsToExport = data.map(row =>
      [row.hpo, row.name, row.chineseName, row.definition, row.definitionCn, row.confidence, row.remark]
        .map(sanitizeCell)
        .join('\t')
    );
    const content = `${header}\n${rowsToExport.join('\n')}\n`;
    const blob = new Blob(['\uFEFF' + content], { type: 'text/tab-separated-values;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const now = new Date();
    const pad = (n: number) => n.toString().padStart(2, '0');
    a.download = `DeepHPO_${now.toISOString().slice(0, 10)}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.tsv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 立即 revoke 会让部分浏览器取消下载，延迟释放
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [data]);

  return (
    <div className="w-full h-full flex flex-col rounded-lg shadow-sm overflow-hidden">
      <div className="overflow-y-auto overflow-x-hidden bg-white dark:bg-gray-800">
        <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
          <thead className="bg-gray-50 dark:bg-gray-700 sticky top-0 z-10">
            {table.getHeaderGroups().map(headerGroup => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map(header => (
                  <th
                    key={header.id}
                    className="px-4 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-300 uppercase tracking-wider bg-gray-50 dark:bg-gray-700"
                    style={{ width: header.getSize() }}
                  >
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          {showLoadingRow ? (
            <tbody>
              <tr>
                <td colSpan={Math.max(1, visibleColumnCount)} className="text-center py-4 text-gray-500 dark:text-gray-400">
                  正在加载数据，分析中，安坐和放松...
                </td>
              </tr>
            </tbody>
          ) : (
            <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
              {rows.map(row => (
                <tr
                  key={row.id}
                  className="hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors relative group"
                >
                  {row.getVisibleCells().map((cell, ci) => (
                    <td
                      key={cell.id}
                      className="px-4 py-4 whitespace-normal text-sm text-gray-700 dark:text-gray-300"
                      style={{ width: cell.column.getSize() }}
                    >
                      <div className="relative z-0">
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </div>
                      {/* Hover 弹窗：放在第一个 td 内 */}
                      {ci === 0 && (
                        <div className="opacity-0 group-hover:opacity-100 pointer-events-none absolute left-0 right-0 top-full mt-1 z-20 transition-opacity">
                          <div className="bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg shadow-lg p-3 mr-4 text-sm max-w-xl space-y-1">
                            <div>
                              <span className="font-medium text-blue-600 dark:text-blue-400">Description: </span>
                              <span className="text-gray-700 dark:text-gray-300">{row.original.definition || '-'}</span>
                            </div>
                            <div>
                              <span className="font-medium text-blue-600 dark:text-blue-400">描述: </span>
                              <span className="text-gray-700 dark:text-gray-300">{row.original.definitionCn || '-'}</span>
                            </div>
                          </div>
                        </div>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
              {/* 填充空行使表格填满 */}
              {Array.from({ length: Math.max(0, PAGE_SIZE - rows.length) }).map((_, i) => (
                <tr key={`empty-${i}`} className="h-[56px]">
                  {table.getVisibleLeafColumns().map((_, j) => (
                    <td key={j} className="px-4 py-4 text-sm">&nbsp;</td>
                  ))}
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </div>

      {/* 分页信息 - 底部 */}
      {data.length > 0 && (
        <div className="px-4 py-2 bg-white dark:bg-gray-800 text-sm text-gray-600 dark:text-gray-300 flex items-center justify-between border-t border-gray-200 dark:border-gray-600">
          <div>
            显示 {table.getState().pagination.pageIndex * PAGE_SIZE + 1} - {Math.min((table.getState().pagination.pageIndex + 1) * PAGE_SIZE, data.length)} / 共 {data.length} 条结果
          </div>
          <div className="flex items-center gap-2">
            <div ref={menuContainerRef} className="relative">
              <button
                type="button"
                onClick={() => setShowColumnMenu(prev => !prev)}
                className="px-3 py-1 rounded bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600 transition-colors"
                aria-haspopup="true"
                aria-expanded={showColumnMenu}
              >
                列
              </button>
              {showColumnMenu && (
                <div className="absolute right-0 bottom-full mb-2 z-30 w-40 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg p-2 space-y-1">
                  {table.getAllLeafColumns().map(column => (
                    <label key={column.id} className="flex items-center gap-2 px-1 py-0.5 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        checked={column.getIsVisible()}
                        onChange={column.getToggleVisibilityHandler()}
                        disabled={column.id === 'hpo' || column.id === 'name' || column.id === 'chineseName'}
                      />
                      <span>
                        {typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={handleExport}
              className="px-3 py-1 rounded bg-blue-500 text-white hover:bg-blue-600 transition-colors"
            >
              导出
            </button>
            <button
              type="button"
              onClick={() => table.previousPage()}
              disabled={!table.getCanPreviousPage()}
              className="px-3 py-1 rounded bg-blue-500 text-white disabled:bg-gray-300 disabled:cursor-not-allowed hover:bg-blue-600 transition-colors"
            >
              上一页
            </button>
            <span>
              第 {table.getState().pagination.pageIndex + 1} / {Math.max(1, table.getPageCount())} 页
            </span>
            <button
              type="button"
              onClick={() => table.nextPage()}
              disabled={!table.getCanNextPage()}
              className="px-3 py-1 rounded bg-blue-500 text-white disabled:bg-gray-300 disabled:cursor-not-allowed hover:bg-blue-600 transition-colors"
            >
              下一页
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
