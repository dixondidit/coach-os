import { is, SQL } from 'drizzle-orm';
import { getTableConfig, SQLiteSyncDialect, SQLiteTable } from 'drizzle-orm/sqlite-core';

import * as schema from '../db/schema';

const dialect = new SQLiteSyncDialect();

const tables = Object.values(schema)
  .filter((value) => is(value, SQLiteTable))
  .map((table) => {
    const config = getTableConfig(table);
    const compositePrimaryKey = config.primaryKeys[0]?.columns.map((column) => column.name) ?? [];

    return {
      name: config.name,
      columns: config.columns.map((column) => ({
        name: column.name,
        type: column.getSQLType().toLowerCase(),
        notNull: column.notNull,
        defaultSql: renderDefault(column.default),
        primaryKeyPosition: compositePrimaryKey.length > 0
          ? Math.max(0, compositePrimaryKey.indexOf(column.name) + 1)
          : column.primary ? 1 : 0,
      })),
      indexes: [
        ...config.columns
          .filter((column) => column.isUnique)
          .map((column) => ({ name: column.uniqueName, unique: true, columns: [column.name] })),
        ...config.indexes.map((index) => ({
          name: index.config.name,
          unique: index.config.unique,
          columns: index.config.columns.map((column) => 'name' in column ? column.name : String(column)),
        })),
      ].sort((left, right) => (left.name || '').localeCompare(right.name || '')),
      foreignKeys: config.foreignKeys.map((foreignKey) => {
        const reference = foreignKey.reference();
        return {
          columns: reference.columns.map((column) => column.name),
          foreignTable: getTableConfig(reference.foreignTable).name,
          foreignColumns: reference.foreignColumns.map((column) => column.name),
          onDelete: (foreignKey.onDelete ?? 'no action').toLowerCase(),
          onUpdate: (foreignKey.onUpdate ?? 'no action').toLowerCase(),
        };
      }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
      checks: config.checks.map((constraint) => ({
        name: constraint.name,
        expression: dialect.sqlToQuery(constraint.value).sql,
      })).sort((left, right) => (left.name || '').localeCompare(right.name || '')),
    };
  })
  .sort((left, right) => (left.name || '').localeCompare(right.name || ''));

process.stdout.write(JSON.stringify(tables));

function renderDefault(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (is(value, SQL)) return dialect.sqlToQuery(value).sql;
  throw new Error(`Unsupported Drizzle default: ${String(value)}`);
}
