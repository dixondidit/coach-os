import assert from 'node:assert/strict';
import test from 'node:test';
import { clientResourceGroupKey, groupClientResources } from '../src/lib/clientResourceGroups';

const row = (id: number, type: string) => ({ id, type });

test('groups resources as Watch, Read, Equipment in that order', () => {
  const groups = groupClientResources([row(1, 'equipment'), row(2, 'link'), row(3, 'video'), row(4, 'article')]);
  assert.deepEqual(groups.map((group) => group.heading), ['Watch', 'Read', 'Equipment']);
  assert.deepEqual(groups.map((group) => group.resources.map((resource) => resource.id)), [[3], [2, 4], [1]]);
});

test('keeps input order within a group', () => {
  const [read] = groupClientResources([row(5, 'article'), row(6, 'link'), row(7, 'article')]);
  assert.deepEqual(read.resources.map((resource) => resource.id), [5, 6, 7]);
});

test('hides empty groups', () => {
  assert.deepEqual(groupClientResources([row(1, 'video'), row(2, 'equipment')]).map((group) => group.key), ['watch', 'equipment']);
  assert.deepEqual(groupClientResources([]), []);
});

test('an unknown type lands in Read instead of vanishing', () => {
  assert.equal(clientResourceGroupKey('podcast'), 'read');
  assert.equal(clientResourceGroupKey(''), 'read');
  assert.equal(clientResourceGroupKey(null), 'read');
  const groups = groupClientResources([row(1, 'podcast'), row(2, 'video')]);
  assert.deepEqual(groups.map((group) => [group.heading, group.resources.map((resource) => resource.id)]), [['Watch', [2]], ['Read', [1]]]);
});

test('matches type case-insensitively', () => {
  assert.equal(clientResourceGroupKey('Video'), 'watch');
  assert.equal(clientResourceGroupKey(' EQUIPMENT '), 'equipment');
});
