import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan, descriptionToLines } from '../lib/goals.mjs';

const payment = `**Очікуваний результат:** підготувати погоджені фічі.
**Передача на регрес:** 07.12.

## Must have

https://alliancedigital.atlassian.net/browse/PC-14554  

    https://alliancedigital.atlassian.net/browse/PC-13720

  https://alliancedigital.atlassian.net/browse/WCB-780

## Should have

https://alliancedigital.atlassian.net/browse/PC-14719  

## Could have

https://alliancedigital.atlassian.net/browse/PC-12393  

https://alliancedigital.atlassian.net/browse/PC-12407  під питанням`;

const ux = `**Must-have**

https://alliancedigital.atlassian.net/browse/CB-21403

**Could-have**

https://alliancedigital.atlassian.net/browse/CB-21354  

Потрібно вилити лише Андроїд(не забрали в рамках сторі чомусь):
https://alliancedigital.atlassian.net/browse/PC-13027  
https://alliancedigital.atlassian.net/browse/PC-8380  

**Задачі PO**`;

test('markdown plan with headings and notes', () => {
  const { items, warnings } = parsePlan(descriptionToLines(payment));
  assert.deepEqual(items.map(i => [i.key, i.category]), [
    ['PC-14554', 'Must'], ['PC-13720', 'Must'], ['WCB-780', 'Must'], ['PC-14719', 'Should'], ['PC-12393', 'Could'], ['PC-12407', 'Could']]);
  assert.equal(items.at(-1).note, 'під питанням');
  assert.equal(items.at(-1).uncertain, true);
  assert.equal(warnings.length, 0);
});

test('subheading text becomes note; PO heading recognised', () => {
  const { items } = parsePlan(descriptionToLines(ux));
  assert.equal(items.find(i => i.key === 'PC-13027').note, 'Потрібно вилити лише Андроїд(не забрали в рамках сторі чомусь)');
  assert.equal(items.find(i => i.key === 'CB-21354').note, null);
  const po = parsePlan(descriptionToLines('**Задачі PO**\n* https://x/browse/BA-4663'));
  assert.equal(po.items[0].category, 'PO');
});

test('ADF description', () => {
  const adf = { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Must-have', marks: [{ type: 'strong' }] }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url: 'https://alliancedigital.atlassian.net/browse/CB-20884' } }] }] }] },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Should have' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'CB-21246', marks: [{ type: 'link', attrs: { href: 'https://alliancedigital.atlassian.net/browse/CB-21246' } }] }] },
  ] };
  const { items } = parsePlan(descriptionToLines(JSON.stringify(adf)));
  assert.deepEqual(items.map(i => [i.key, i.category]), [['CB-20884', 'Must'], ['CB-21246', 'Should']]);
});
