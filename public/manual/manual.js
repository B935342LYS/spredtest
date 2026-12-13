/**
 * URL의 항목과 상위 접힘 영역을 열고 해당 제목으로 이동한다.
 * - 인수 : 없음. 현재 location.hash를 읽는다.
 * - 반환값 : 없음.
 */
function revealManualSection() {
    let id;
    try {
        id = decodeURIComponent(location.hash.slice(1));
    } catch {
        return;
    }
    const target = document.getElementById(id);
    if (!target) return;

    // 하위 제목이 숨겨져 있어도 상위 장부터 모두 펼쳐 링크 위치를 표시한다.
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });

    for (const link of document.querySelectorAll('.manual-toc a')) {
        if (link.getAttribute('href') === location.hash) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
    }
}

/**
 * 같은 링크를 다시 눌러도 사용자가 접은 항목을 다시 펼친다.
 * - 인수 : event : 문서의 클릭 이벤트.
 * - 반환값 : 없음.
 */
function handleManualLinkClick(event) {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    if (link && link.getAttribute('href') === location.hash) revealManualSection();
}

window.addEventListener('hashchange', revealManualSection);
document.addEventListener('click', handleManualLinkClick);
window.addEventListener('load', revealManualSection);
