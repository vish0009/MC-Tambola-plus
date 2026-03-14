const assert = require('assert');
const http = require('http');
const path = require('path');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}: ${e.message}`);
    failed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}: ${e.message}`);
    failed++;
  }
}

// ---- Tests will be added here ----

test('JSON round-trip of empty state', () => {
  const data = JSON.parse('{}');
  assert.deepStrictEqual(data, {});
});

const { generateTicket } = require('./server');

test('ticket is 3x9 grid', () => {
  const t = generateTicket();
  assert.strictEqual(t.length, 3);
  t.forEach(row => assert.strictEqual(row.length, 9));
});

test('each row has exactly 5 non-zero numbers', () => {
  for (let i = 0; i < 20; i++) {
    const t = generateTicket();
    t.forEach((row, r) => {
      const count = row.filter(n => n !== 0).length;
      assert.strictEqual(count, 5, `Row ${r} has ${count} numbers, expected 5`);
    });
  }
});

test('numbers in correct column ranges', () => {
  const ranges = [
    [1,9],[10,19],[20,29],[30,39],[40,49],
    [50,59],[60,69],[70,79],[80,90]
  ];
  for (let i = 0; i < 20; i++) {
    const t = generateTicket();
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 9; c++) {
        const n = t[r][c];
        if (n !== 0) {
          assert(n >= ranges[c][0] && n <= ranges[c][1],
            `Number ${n} in col ${c} out of range [${ranges[c]}]`);
        }
      }
    }
  }
});

test('column numbers sorted ascending top-to-bottom', () => {
  for (let i = 0; i < 20; i++) {
    const t = generateTicket();
    for (let c = 0; c < 9; c++) {
      const nums = t.map(row => row[c]).filter(n => n !== 0);
      for (let j = 1; j < nums.length; j++) {
        assert(nums[j] > nums[j-1], `Col ${c} not sorted: ${nums}`);
      }
    }
  }
});

test('all numbers in ticket are unique', () => {
  for (let i = 0; i < 20; i++) {
    const t = generateTicket();
    const nums = t.flat().filter(n => n !== 0);
    assert.strictEqual(new Set(nums).size, nums.length, 'Duplicate numbers in ticket');
    assert.strictEqual(nums.length, 15, `Expected 15 numbers, got ${nums.length}`);
  }
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
