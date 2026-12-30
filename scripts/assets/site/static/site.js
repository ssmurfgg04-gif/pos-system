// The website's only script. It lives in a file because the site's security
// header (netlify.toml) refuses scripts written inside a page.
(function () {
  'use strict'

  // 1. The main download button follows the visitor's computer.
  var main = document.getElementById('dl-main')
  if (main) {
    var ua = navigator.userAgent || ''
    var phone = /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    var os = /Macintosh|Mac OS X/i.test(ua) ? 'mac' : /Linux|X11/i.test(ua) ? 'linux' : 'windows'
    if (phone) {
      main.textContent = 'Send the link to your computer'
      main.href = main.getAttribute('data-share')
    } else if (os !== 'windows') {
      main.textContent = os === 'mac' ? 'Download for Mac' : 'Download for Linux'
      main.href = '#download' // Mac has two chips, Linux needs a command: show both
    }
  }

  // 2. "Tell another shop owner": the buttons carry whatever is in the box.
  var box = document.getElementById('share-text')
  if (box) {
    var said = document.getElementById('share-said')
    var link = function () {
      var t = encodeURIComponent(box.value)
      document.getElementById('share-wa').href = 'https://wa.me/?text=' + t
      document.getElementById('share-sms').href = 'sms:?&body=' + t
      document.getElementById('share-mail').href = 'mailto:?subject=' + encodeURIComponent('A till for your shop') + '&body=' + t
    }
    box.addEventListener('input', link)
    link()
    document.getElementById('share-copy').addEventListener('click', function () {
      var ok = function () { said.textContent = 'Copied. Paste it in any chat or email.' }
      var byHand = function () {
        box.focus(); box.select()
        var done = false
        try { done = document.execCommand('copy') } catch (e) { done = false }
        if (done) ok(); else said.textContent = 'Press and hold the message, then tap Copy.'
      }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(box.value).then(ok, byHand)
      else byHand()
    })
    var more = document.getElementById('share-more')
    if (navigator.share) {
      more.hidden = false
      more.addEventListener('click', function () { navigator.share({ text: box.value }).catch(function () {}) })
    }
  }
})()
