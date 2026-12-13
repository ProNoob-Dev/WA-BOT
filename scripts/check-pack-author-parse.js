/**
 * Pack/author argument parsing for /sticker and steal.
 *
 * Regression: the old regexes /pack\s+([^author]+)/ and /author\s+([^pack]+)/
 * used character classes, so names were cut at those letters:
 * pack "Deepak" became "Deep", author "Sassy" became "S".
 * Values must run until the next keyword or end of text, in full.
 */

import assert from 'assert';
import StickerController from '../src/controllers/StickerController.js';

const ctl = new StickerController({});
const parse = (s) => ctl._parsePackAuthor(s);

let n = 0;
const eq = (actual, expected, label) => {
    assert.deepStrictEqual(actual, expected, label);
    n++;
    console.log(`ok ${n} - ${label}`);
};

// The reported case: /sticker author owner pack Deepak
eq(parse('author owner pack Deepak'), { pack: 'Deepak', author: 'owner' }, 'reported case, author first');
eq(parse('pack Deepak author owner'), { pack: 'Deepak', author: 'owner' }, 'pack first');
// Names full of the old excluded letters
eq(parse('pack Sassy Bot author Jaikishan'), { pack: 'Sassy Bot', author: 'Jaikishan' }, 'multi-word pack');
eq(parse('author Sassy pack Kapoor'), { pack: 'Kapoor', author: 'Sassy' }, 'author with a, pack with p/a');
// Single keyword only
eq(parse('pack Deepak'), { pack: 'Deepak', author: null }, 'pack only');
eq(parse('author Deepak'), { pack: null, author: 'Deepak' }, 'author only');
// Trailing shape keyword is not part of the name
eq(parse('pack Deepak circle'), { pack: 'Deepak', author: null }, 'trailing circle stripped');
eq(parse('circle pack Deepak author owner'), { pack: 'Deepak', author: 'owner' }, 'leading circle ignored');
// Nothing given
eq(parse(''), { pack: null, author: null }, 'empty');
eq(parse('circle'), { pack: null, author: null }, 'shape only');

console.log(`\n${n}/${n} pack-author parse checks passed`);
