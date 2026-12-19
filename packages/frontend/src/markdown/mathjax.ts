import getScript from "getscript-promise";

const TEX_PACKAGES = ["ams", "boldsymbol", "colorv2", "html", "noundefined", "physics"];

async function startMathJax() {
  window.MathJax = {
    loader: {
      load: ["input/tex-base", ...TEX_PACKAGES.map(packageName => `[tex]/${packageName}`), "output/chtml", "ui/safe"]
    },
    tex: {
      packages: ["base", ...TEX_PACKAGES]
    },
    chtml: {
      adaptiveCSS: false
    }
  };
  await getScript(`${window.publicPath}${VENDOR.mathjax}/startup.js`);
  await window.MathJax.startup.promise;
  await window.MathJax.startup.document.updateDocument();
}

let loaded = false;
let loading: Promise<void> = null;

/**
 * Loads MathJax once: there's one load at a time, and a successful one is kept. A failed load is forgotten (its error
 * goes to whoever waited for it), so the next formula, or a retry after the connection came back, loads it again.
 */
export function loadMathJax(): Promise<void> | null {
  if (loaded) return null;
  if (!loading) {
    loading = startMathJax().then(
      () => {
        loaded = true;
      },
      error => {
        loading = null;
        throw error;
      }
    );
  }
  return loading;
}

export function renderMath(math: string, display: boolean) {
  try {
    window.MathJax.texReset();
    const wrapper = window.MathJax.tex2chtml(math, {
      display
    }) as HTMLElement;

    wrapper.title = math;

    const copy = document.createElement("span");
    copy.className = "copy";
    copy.innerText = math;
    wrapper.appendChild(copy);

    return wrapper;
  } catch (e) {
    console.log(e);

    const wrapper = document.createElement("mjx-container");
    wrapper.className = "MathJax";
    wrapper.setAttribute("jax", "CHTML");
    if (display) wrapper.setAttribute("display", "true");

    const message = document.createElement("span");
    message.innerText = `Failed to render math, ${String(e)}`;
    message.style.fontWeight = "bold";
    message.style.display = "inline-block";
    message.style.border = "2px solid var(--theme-foreground)";
    message.style.padding = "0 4px";

    wrapper.appendChild(message);
    return wrapper;
  }
}
