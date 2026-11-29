(function () {
  "use strict";
  var back = document.getElementById("backToMuchi");
  if (!back) return;
  back.addEventListener("click", function (event) {
    if (window.history.length > 1) {
      event.preventDefault();
      window.history.back();
    }
  });
})();
