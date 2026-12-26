/**
 * When a payer's name fits more than one tenant or none exactly (made-up names): the tenant the payer's name covers
 * best ("Marco" over "Marco Ortiz" for Marco T Vela), else the one at the deposit's property; a name spelled almost the
 * same (Leondo for Leonardo); never a different name of the same length (Jean for Marco), never a tie guessed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameWords, editDistance, closeWord, breakNameTie, closeNameMatch, type NameCandidate } from '../../src/lib/nameMatch';
import { peopleOnCheck } from '../../src/services/bankDeposit';

const c = (id: string, propertyId: string, ...names: string[]): NameCandidate => ({ id, propertyId, names });

test('words, distances, close spellings', () => {
  assert.deepEqual(nameWords('Marco T. Vela / Lucia R Vela'), ['marco', 'vela', 'lucia', 'vela']);
  assert.deepEqual(nameWords('José Peña'), ['jose', 'pena']);
  assert.equal(editDistance('leondo', 'leonardo'), 2);
  assert.equal(closeWord('leondo', 'leonardo'), true);
  assert.equal(closeWord('rosalin', 'rosalind'), true);
  assert.equal(closeWord('ana', 'ina'), false); // short names: nothing off allowed
  assert.equal(closeWord('maria', 'mario'), true);
  assert.equal(closeWord('martinez', 'ramirez'), false); // a different first letter
  assert.equal(closeWord('beatriz', 'bernardo'), false);
});

test('a tie: the name covered best, else the one at the deposit\'s property', () => {
  const payer = nameWords('Marco T Vela / Lucia R Vela');
  // All of "Marco" is in it, half of "Marco Ortiz".
  assert.equal(breakNameTie(payer, [c('park7', 'park', 'Marco'), c('house', 'home', 'Marco Ortiz')]), 'park7');
  // Two tenants entered as "Marco": the one at the property the deposit's other checks are from.
  assert.equal(breakNameTie(payer, [c('park7', 'park', 'Marco'), c('other', 'home', 'Marco')]), null);
  assert.equal(breakNameTie(payer, [c('park7', 'park', 'Marco'), c('other', 'home', 'Marco')], ['park']), 'park7');
});

test('a name spelled almost the same, when no name fits', () => {
  const lease = [c('t1', 'park', 'Beatriz'), c('t2', 'park', 'Leonardo'), c('t6', 'park', 'Tomas'), c('t4', 'park', 'Rosalind')];
  assert.equal(closeNameMatch(nameWords('Leondo Arce'), lease), 't2');
  assert.equal(closeNameMatch(nameWords('Rosalin Duarte'), lease), 't4');
  // Nothing close: no guess.
  assert.equal(closeNameMatch(nameWords('Ruben Salas / Elena Salas'), lease), null);
  // Close to two tenants: the one at the deposit's property, else none.
  const two = [c('a', 'park', 'Maria'), c('b', 'home', 'Mario')];
  assert.equal(closeNameMatch(nameWords('Marie Lopez'), two), null);
  assert.equal(closeNameMatch(nameWords('Marie Lopez'), two, ['park']), 'a');
});

test('the people on a check', () => {
  assert.deepEqual(peopleOnCheck('Alex Rivera / Sam Rivera'), ['Alex Rivera', 'Sam Rivera']);
  assert.deepEqual(peopleOnCheck('Alex & Sam Rivera'), ['Alex', 'Sam Rivera']);
  assert.deepEqual(peopleOnCheck('Noah Bell'), ['Noah Bell']);
  assert.deepEqual(peopleOnCheck(null), []);
});
