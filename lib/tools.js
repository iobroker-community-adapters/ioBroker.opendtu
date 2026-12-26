/**
 * Returns a number with at least two digits, e.g. 5 → "05".
 *
 * @param num number from 0 to 99
 */
function pad2(num) {
    const s = `0${num}`;
    return s.substring(s.length - 2);
}

module.exports = {
    pad2: pad2,
};
