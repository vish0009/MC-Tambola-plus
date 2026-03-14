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

const { generateTicket, validateClaim } = require('./server');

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

// Helper: build a mock game + player for testing
function mockGame(calledNumbers, ticket, marked) {
  return {
    calledNumbers,
    players: new Map([[1, { playerId: 1, ticket, marked }]])
  };
}

// Fixed ticket for tests:
const T = [
  [0, 11, 0, 33, 0, 55, 0, 77, 80],   // row 0: 11,33,55,77,80
  [3, 0, 22, 0, 44, 0, 66, 0, 88],    // row 1: 3,22,44,66,88
  [7, 0, 29, 0, 48, 0, 62, 0, 90],    // row 2: 7,29,48,62,90
];

test('earlyFive: valid when 5+ numbers called and marked', () => {
  const g = mockGame([11,33,55,77,80], T, [11,33,55,77,80]);
  assert.strictEqual(validateClaim(g, 1, 'earlyFive').valid, true);
});

test('earlyFive: invalid when fewer than 5 numbers marked', () => {
  const g = mockGame([11,33,55,77], T, [11,33,55,77]);
  assert.strictEqual(validateClaim(g, 1, 'earlyFive').valid, false);
});

test('topLine: valid when all row 0 numbers called and marked', () => {
  const g = mockGame([11,33,55,77,80,3], T, [11,33,55,77,80]);
  assert.strictEqual(validateClaim(g, 1, 'topLine').valid, true);
});

test('topLine: invalid when one row 0 number not called', () => {
  const g = mockGame([11,33,55,77], T, [11,33,55,77]); // missing 80
  assert.strictEqual(validateClaim(g, 1, 'topLine').valid, false);
});

test('corners: valid when 4 corner numbers called+marked', () => {
  // Corners: firstOf(row0)=11, lastOf(row0)=80, firstOf(row2)=7, lastOf(row2)=90
  const g = mockGame([11,80,7,90,3], T, [11,80,7,90]);
  assert.strictEqual(validateClaim(g, 1, 'corners').valid, true);
});

test('fullHouse: valid when all 15 numbers called+marked', () => {
  const all = [11,33,55,77,80,3,22,44,66,88,7,29,48,62,90];
  const g = mockGame(all, T, all);
  assert.strictEqual(validateClaim(g, 1, 'fullHouse').valid, true);
});

test('fullHouse: invalid when one missing', () => {
  const all = [11,33,55,77,80,3,22,44,66,88,7,29,48,62]; // missing 90
  const g = mockGame(all, T, all);
  assert.strictEqual(validateClaim(g, 1, 'fullHouse').valid, false);
});

test('client marks do not count if number not called', () => {
  // Player marked 80 but it was never called
  const g = mockGame([11,33,55,77], T, [11,33,55,77,80]);
  assert.strictEqual(validateClaim(g, 1, 'topLine').valid, false);
});

// ── Edge cases ────────────────────────────────────────────────────────────────
test('validateClaim called twice with same args returns same result', () => {
  const g = mockGame([11,33,55,77,80,3], T, [11,33,55,77,80]);
  const r1 = validateClaim(g, 1, 'topLine');
  const r2 = validateClaim(g, 1, 'topLine');
  assert.strictEqual(r1.valid, r2.valid);
});

test('unknown prize key returns invalid', () => {
  const g = mockGame([11], T, [11]);
  assert.strictEqual(validateClaim(g, 1, 'bogusKey').valid, false);
});

test('missing player returns invalid', () => {
  const g = mockGame([11], T, [11]);
  assert.strictEqual(validateClaim(g, 999, 'topLine').valid, false);
});

test('middleLine: valid when all row 1 called and marked', () => {
  const nums = [3, 22, 44, 66, 88];
  const g = mockGame(nums, T, nums);
  assert.strictEqual(validateClaim(g, 1, 'middleLine').valid, true);
});

test('bottomLine: valid when all row 2 called and marked', () => {
  const nums = [7, 29, 48, 62, 90];
  const g = mockGame(nums, T, nums);
  assert.strictEqual(validateClaim(g, 1, 'bottomLine').valid, true);
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
