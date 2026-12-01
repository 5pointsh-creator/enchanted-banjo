// "Share this tree" / "Share this star": the dedication's own link, opening straight onto it,
// sent through the same sheet as the invitations (invite.js). Shown with the front windows -
// on a preview (?board=preview) until they go live.
(function () {
  var on = false;
  try {
    if (/[?&]board=preview\b/.test(location.search)) sessionStorage.setItem('bsBoard', '1');
    on = sessionStorage.getItem('bsBoard') === '1';
  } catch (e) { on = /[?&]board=preview\b/.test(location.search); }
  window.BSShareOne = {
    on: on,
    open: function (kind, d) {
      var link = location.origin + '/' + kind + '/' + d.id, n = d.name || 'someone';
      var tree = kind === 'tree';
      window.BSInvite.open({
        heading: tree ? 'Share this tree' : 'Share this star', subject: (tree ? 'A tree for ' : 'A star for ') + n, link: link,
        messages: tree
          ? ['I planted a tree in the Banjo Spirits forest for ' + n + '. You can walk right up to it here.',
             'There is a tree for ' + n + ' in a quiet forest online. Go and stand with it for a minute.',
             'Thinking of ' + n + '. Their tree is in the forest, with the words I left for them.']
          : ['I dedicated a star to ' + n + ' in the Banjo Spirits sky. This link turns the sky straight to it.',
             'Look up: there is a star for ' + n + ' now. Here it is.',
             'Thinking of ' + n + '. Their star is in the sky, with the words I left for them.']
      });
    }
  };
})();
