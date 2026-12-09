import { describe, expect, it } from 'vitest';
import { GRID_UNIT, parseBlueprint, snapToGrid } from '../src/index.js';

describe('Blueprint DSL', () => {
  it('snaps coordinates to 10-unit (100-mil) grid', () => {
    expect(GRID_UNIT).toBe(10);
    expect(snapToGrid(14)).toBe(10);
    expect(snapToGrid(16)).toBe(20);
    expect(snapToGrid(-15)).toBe(-10);
  });

  it('parses a valid schematic blueprint', () => {
    const bp = parseBlueprint({
      title: 'Test Board',
      revision: '1.0',
      blocks: [
        {
          id: 'b1',
          title: 'Input',
          role: 'input',
          components: [
            {
              ref: 'R1',
              kind: 'resistor',
              value: '10k',
              pins: [
                { number: '1', name: '1', side: 'left', electricalType: 'passive' },
                { number: '2', name: '2', side: 'right', electricalType: 'passive' },
              ],
            },
          ],
        },
      ],
      nets: [
        {
          name: 'SIG1',
          kind: 'signal',
          connections: [{ ref: 'R1', pin: '1' }],
        },
      ],
    });

    expect(bp.title).toBe('Test Board');
    expect(bp.blocks).toHaveLength(1);
  });

  it('rejects duplicate component refs', () => {
    expect(() =>
      parseBlueprint({
        title: 'Dup Test',
        revision: '1.0',
        blocks: [
          {
            id: 'b1',
            title: 'Block 1',
            role: 'input',
            components: [
              {
                ref: 'R1',
                kind: 'resistor',
                value: '10k',
                pins: [
                  { number: '1', name: '1', side: 'left', electricalType: 'passive' },
                ],
              },
              {
                ref: 'R1',
                kind: 'resistor',
                value: '4.7k',
                pins: [
                  { number: '1', name: '1', side: 'left', electricalType: 'passive' },
                ],
              },
            ],
          },
        ],
        nets: [],
      }),
    ).toThrow(/Duplicate component ref/);
  });

  it('rejects invalid pin sides', () => {
    expect(() =>
      parseBlueprint({
        title: 'Invalid Pin',
        revision: '1.0',
        blocks: [
          {
            id: 'b1',
            title: 'Block 1',
            role: 'input',
            components: [
              {
                ref: 'R1',
                kind: 'resistor',
                value: '10k',
                pins: [
                  { number: '1', name: '1', side: 'diagonal', electricalType: 'passive' },
                ],
              },
            ],
          },
        ],
        nets: [],
      }),
    ).toThrow();
  });
});
