// parse.cjs — общий канон для ВК и ТГ (план .kilo/plans/20261107-shared-modules-plan.md):
// города/часовые пояса, триггеры, гедком-импорт, родословная роспись -+=, packToCsv. ВК require-ит из lunarreturns.js, ТГ импортирует через
// ESM-шим tgcloud/lib/parse.js; правки — только здесь, дословных копий больше нет.
const {oldStyleDate} = require('./religion.cjs');
const { datePlusYears } = require('./flat.cjs');
const { eventToMsk, localEvent, DEAT_Y_ABT, DIV_Y_ABT, undatedDeathBound } = require('./event-time.cjs');
const { approxOut } = require('./text.cjs');

const ZONE_EPOCHS=[["",0,"1941-09-20",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1943-11-06",0,"1990-07-01",-1,"1990-09-30",0,"1992-01-19",-1,"2011-10-30",-2,"2012-03-25",-1,"2012-10-28",-2,"2013-03-31",-1,"2013-10-27",-2,"2014-03-30",-1,"2015-03-29",0,"2015-10-25",-1,"2016-03-27",0,"2016-10-30",-1,"2017-03-26",0,"2017-10-29",-1,"2018-03-25",0,"2018-10-28",-1,"2019-03-31",0,"2019-10-27",-1,"2020-03-29",0,"2020-10-25",-1,"2021-03-28",0,"2021-10-31",-1,"2022-03-27",0,"2022-10-30",-1,"2023-03-26",0,"2023-10-29",-1,"2024-03-31",0,"2024-10-27",-1,"2025-03-30",0,"2025-10-26",-1,"2026-03-29",0,"2026-10-25",-1],["",0,"1941-11-01",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1944-04-03",-1,"1944-04-13",0,"1990-03-25",-1,"1990-07-01",-2,"1990-09-30",-1,"1991-09-29",0,"1992-01-19",-1,"1994-05-01",0,"1997-03-30",-1,"2011-10-30",-2,"2012-03-25",-1,"2012-10-28",-2,"2013-03-31",-1,"2013-10-27",-2,"2014-03-30",0],["",0,"1941-06-28",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1944-04-03",-1,"1944-07-03",0,"1990-03-25",-1,"1990-09-30",0,"1992-01-19",-1,"2014-10-26",0],["",-2,"1940-08-03",0,"1941-06-24",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1944-04-03",-1,"1944-08-01",0,"1989-03-26",-1,"1991-03-31",0,"1992-01-19",-1,"1998-03-29",-2,"1999-10-31",-1,"2000-03-26",-2,"2000-10-29",-1,"2001-03-25",-2,"2001-10-28",-1,"2002-03-31",-2,"2002-10-27",-1,"2011-10-30",-2,"2012-03-25",-1,"2012-10-28",-2,"2013-03-31",-1,"2013-10-27",-2,"2014-03-30",-1,"2015-03-29",0,"2015-10-25",-1,"2016-03-27",0,"2016-10-30",-1,"2017-03-26",0,"2017-10-29",-1,"2018-03-25",0,"2018-10-28",-1,"2019-03-31",0,"2019-10-27",-1,"2020-03-29",0,"2020-10-25",-1,"2021-03-28",0,"2021-10-31",-1,"2022-03-27",0,"2022-10-30",-1,"2023-03-26",0,"2023-10-29",-1,"2024-03-31",0,"2024-10-27",-1,"2025-03-30",0,"2025-10-26",-1,"2026-03-29",0,"2026-10-25",-1],["",-1,"1940-08-05",0,"1941-07-01",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1944-04-03",-1,"1944-10-02",-2,"1944-10-13",0,"1989-03-26",-1,"1991-03-31",0,"1992-01-19",-1,"1996-09-29",-2,"1996-10-27",-1,"2000-03-26",-2,"2000-10-29",-1,"2011-10-30",-2,"2012-03-25",-1,"2012-10-28",-2,"2013-03-31",-1,"2013-10-27",-2,"2014-03-30",-1,"2015-03-29",0,"2015-10-25",-1,"2016-03-27",0,"2016-10-30",-1,"2017-03-26",0,"2017-10-29",-1,"2018-03-25",0,"2018-10-28",-1,"2019-03-31",0,"2019-10-27",-1,"2020-03-29",0,"2020-10-25",-1,"2021-03-28",0,"2021-10-31",-1,"2022-03-27",0,"2022-10-30",-1,"2023-03-26",0,"2023-10-29",-1,"2024-03-31",0,"2024-10-27",-1,"2025-03-30",0,"2025-10-26",-1,"2026-03-29",0,"2026-10-25",-1],["",-1,"1940-08-06",0,"1941-09-15",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1944-04-03",-1,"1944-09-22",0,"1989-03-26",-1,"1991-03-31",0,"1992-01-19",-1,"2000-03-26",-2,"2000-10-29",-1,"2001-03-25",-2,"2001-10-28",-1,"2011-10-30",-2,"2012-03-25",-1,"2012-10-28",-2,"2013-03-31",-1,"2013-10-27",-2,"2014-03-30",-1,"2015-03-29",0,"2015-10-25",-1,"2016-03-27",0,"2016-10-30",-1,"2017-03-26",0,"2017-10-29",-1,"2018-03-25",0,"2018-10-28",-1,"2019-03-31",0,"2019-10-27",-1,"2020-03-29",0,"2020-10-25",-1,"2021-03-28",0,"2021-10-31",-1,"2022-03-27",0,"2022-10-30",-1,"2023-03-26",0,"2023-10-29",-1,"2024-03-31",0,"2024-10-27",-1,"2025-03-30",0,"2025-10-26",-1,"2026-03-29",0,"2026-10-25",-1],["",-2,"1940-04-01",-1,"1942-11-02",-2,"1943-03-29",-1,"1943-10-04",-2,"1944-04-03",-1,"1944-10-02",-2,"1945-04-02",-1,"1945-04-29",0,"1945-11-01",-1,"1946-04-07",0,"1989-03-26",-1,"1991-03-31",0,"1992-01-19",-1],["",1,"1988-03-27",0,"1991-03-31",1,"1991-09-29",2,"1992-01-19",1,"1992-03-29",0,"2018-10-28",1,"2020-12-27",0],["",1,"1989-03-26",0,"1991-03-31",1,"1991-09-29",2,"1992-01-19",1,"1992-03-29",0,"2016-03-27",1],["",1,"1989-03-26",0,"1991-03-31",1,"1991-09-29",2,"1992-01-19",1,"1992-03-29",0],["",1,"1989-03-26",0,"1991-09-29",1,"1991-10-20",2,"1992-01-19",1,"2010-03-28",0,"2014-10-26",1],["",1,"1988-03-27",0,"1991-03-31",1,"1991-09-29",2,"1992-01-19",1,"1992-03-29",0,"2016-12-04",1],["",1,"1989-03-26",0,"2016-03-27",1],["",2],["",3],["",4,"1993-05-23",3,"2016-07-24",4],["",4,"1995-05-28",3,"2016-03-27",4],["",4,"2002-05-01",3,"2016-05-29",4],["",4,"2010-03-28",3,"2014-10-26",4],["",4],["",5],["",6,"2014-10-26",5,"2016-03-27",6],["",6],["",7],["",6,"1945-08-25",8,"1981-09-30",7,"1981-10-01",8,"1982-09-30",7,"1982-10-01",8,"1983-09-30",7,"1983-10-01",8,"1997-03-30",7,"2016-03-27",8],["",8,"1981-09-30",7,"1981-10-01",8,"1982-09-30",7,"1982-10-01",8,"1983-09-30",7,"1983-10-01",8,"2014-10-26",7,"2016-04-24",8],["",9,"1981-03-31",10,"1981-04-01",9,"1981-09-30",8,"1981-10-01",9,"1982-03-31",10,"1982-04-01",9,"1982-09-30",8,"1982-10-01",9,"1983-03-31",10,"1983-04-01",9,"1983-09-30",8,"1983-10-01",9,"1984-03-31",10,"1984-04-01",9,"2010-03-28",8,"2014-10-26",9],["",10,"1981-03-31",11,"1981-04-01",10,"1981-09-30",9,"1981-10-01",10,"1982-04-01",9,"1982-09-30",8,"1982-10-01",9,"1983-03-31",10,"1983-04-01",9,"1983-09-30",8,"1983-10-01",9,"1984-03-31",10,"1984-04-01",9,"2010-03-28",8,"2014-10-26",9],["",3,"2005-03-27",2,"2005-10-30",3,"2006-03-26",2,"2006-10-29",3,"2007-03-25",2,"2007-10-28",3,"2008-03-30",2,"2008-10-26",3,"2009-03-29",2,"2009-10-25",3,"2010-03-28",2,"2010-10-31",3,"2011-03-27",2,"2014-10-26",3,"2024-03-01",2],["",2,"1981-10-01",3,"1982-04-01",2,"1991-09-29",3,"1992-03-29",2,"2004-10-31",3,"2005-03-27",2,"2005-10-30",3,"2006-03-26",2,"2006-10-29",3,"2007-03-25",2,"2007-10-28",3,"2008-03-30",2,"2008-10-26",3,"2009-03-29",2,"2009-10-25",3,"2010-03-28",2,"2010-10-31",3,"2011-03-27",2,"2014-10-26",3,"2018-12-21",2],["",2,"1981-10-01",3,"1982-04-01",2,"2005-03-27",1,"2005-10-30",2,"2006-03-26",1,"2006-10-29",2,"2007-03-25",1,"2007-10-28",2,"2008-03-30",1,"2008-10-26",2,"2009-03-29",1,"2009-10-25",2,"2010-03-28",1,"2010-10-31",2,"2011-03-27",1,"2014-10-26",2],["",2,"1981-04-01",1,"1981-10-01",3,"1982-04-01",2,"1999-03-28",1,"2004-10-31",2,"2005-03-27",1,"2005-10-30",2,"2006-03-26",1,"2006-10-29",2,"2007-03-25",1,"2007-10-28",2,"2008-03-30",1,"2008-10-26",2,"2009-03-29",1,"2009-10-25",2,"2010-03-28",1,"2010-10-31",2,"2011-03-27",1,"2014-10-26",2],["",2,"1981-04-01",1,"1981-10-01",3,"1982-04-01",2,"1994-09-25",1,"2004-10-31",2,"2005-03-27",1,"2005-10-30",2,"2006-03-26",1,"2006-10-29",2,"2007-03-25",1,"2007-10-28",2,"2008-03-30",1,"2008-10-26",2,"2009-03-29",1,"2009-10-25",2,"2010-03-28",1,"2010-10-31",2,"2011-03-27",1,"2014-10-26",2],["",3,"1992-01-19",2,"1992-03-29",1,"1992-09-27",2,"1993-03-28",1,"1993-09-26",2,"1994-03-27",1,"1994-09-25",2,"1995-03-26",1,"1995-09-24",2,"1996-03-31",1,"1996-10-27",2,"1997-03-30",1,"1997-10-26",2,"1998-03-29",1,"1998-10-25",2,"1999-03-28",1,"1999-10-31",2,"2000-03-26",1,"2000-10-29",2,"2001-03-25",1,"2001-10-28",2,"2002-03-31",1,"2002-10-27",2,"2003-03-30",1,"2003-10-26",2,"2004-03-28",1,"2004-10-31",2,"2005-03-27",1,"2005-10-30",2,"2006-03-26",1,"2006-10-29",2,"2007-03-25",1,"2007-10-28",2,"2008-03-30",1,"2008-10-26",2,"2009-03-29",1,"2009-10-25",2,"2010-03-28",1,"2010-10-31",2,"2011-03-27",1,"2014-10-26",2],["",2,"1992-03-29",1,"1992-09-27",2,"1993-03-28",1,"1993-09-26",2,"1994-03-27",1,"1994-09-25",2,"1995-03-26",1,"1995-09-24",2,"1996-03-31",1,"1996-10-27",2,"1997-03-30",1,"1997-10-26",2,"1998-03-29",1,"1998-10-25",2,"1999-03-28",1,"1999-10-31",2,"2000-03-26",1,"2000-10-29",2,"2001-03-25",1,"2001-10-28",2,"2002-03-31",1,"2002-10-27",2,"2003-03-30",1,"2003-10-26",2,"2004-03-28",1,"2004-10-31",2,"2005-03-27",1,"2005-10-30",2,"2006-03-26",1,"2006-10-29",2,"2007-03-25",1,"2007-10-28",2,"2008-03-30",1,"2008-10-26",2,"2009-03-29",1,"2009-10-25",2,"2010-03-28",1,"2010-10-31",2,"2011-03-27",1,"2014-10-26",2],["",3,"1991-09-09",2,"1991-09-29",3,"1992-01-19",2,"1992-03-29",1,"1992-09-27",2,"1993-03-28",1,"1993-09-26",2,"1994-03-27",1,"1994-09-25",2,"1995-03-26",1,"1995-09-24",2,"1996-03-31",1,"1996-10-27",2,"1997-03-30",1,"1997-10-26",2,"1998-03-29",1,"1998-10-25",2,"1999-03-28",1,"1999-10-31",2,"2000-03-26",1,"2000-10-29",2,"2001-03-25",1,"2001-10-28",2,"2002-03-31",1,"2002-10-27",2,"2003-03-30",1,"2003-10-26",2,"2004-03-28",1,"2004-10-31",2,"2005-03-27",1,"2005-10-30",2,"2006-03-26",1,"2006-10-29",2,"2007-03-25",1,"2007-10-28",2,"2008-03-30",1,"2008-10-26",2,"2009-03-29",1,"2009-10-25",2,"2010-03-28",1,"2010-10-31",2,"2011-03-27",1,"2014-10-26",2],["",3,"1991-08-31",2,"1991-09-29",3,"1992-01-19",2,"1992-03-29",1,"1992-04-12",2,"1993-03-28",1,"1993-04-11",2,"1994-03-27",1,"1994-04-10",2,"1995-03-26",1,"1995-04-09",2,"1996-03-31",1,"1996-04-07",2,"1996-09-29",1,"1996-10-27",2,"2005-10-30",3,"2006-03-26",2,"2006-10-29",3,"2007-03-25",2,"2007-10-28",3,"2008-03-30",2,"2008-10-26",3,"2009-03-29",2,"2009-10-25",3,"2010-03-28",2,"2010-10-31",3,"2011-03-27",2,"2014-10-26",3],["",0,"1957-03-01",1,"1992-01-19",0,"1992-09-27",1,"1993-03-28",0,"1993-09-26",1,"1994-03-27",0,"1994-09-25",1,"1995-03-26",0,"1995-09-24",1,"2011-10-30",0,"2012-03-25",1,"2012-10-28",0,"2013-03-31",1,"2013-10-27",0,"2014-03-30",1,"2015-03-29",2,"2015-10-25",1],["",0,"1957-03-01",1,"1992-01-19",0,"1994-09-25",1,"1996-10-27",2,"1997-03-30",1,"2004-06-27",0,"2005-10-30",1,"2006-03-26",0,"2006-10-29",1,"2007-03-25",0,"2007-10-28",1,"2008-03-30",0,"2008-10-26",1,"2009-03-29",0,"2009-10-25",1,"2010-03-28",0,"2010-10-31",1,"2011-03-27",0,"2014-10-26",1],["",0,"1957-03-01",1,"1992-01-19",0,"1995-09-24",1,"1996-03-31",0,"1996-10-27",1,"2011-10-30",0,"2014-10-26",1]];
const CITY_ZONE={"Киев":0,"Харьков":0,"Ровно":0,"Луцк":0,"Тернополь":0,"Хмельницкий":0,"Винница":0,"Житомир":0,"Черкассы":0,"Чернигов":0,"Сумы":0,"Полтава":0,"Черновцы":0,"Ужгород":0,"Мукачево":0,"Запорожье":0,"Днепр":0,"Кривой Рог":0,"Днепропетровск":0,"Никополь":0,"Симферополь":1,"Севастополь":1,"Керчь":1,"Феодосия":1,"Ялта":1,"Минск":2,"Гомель":2,"Брест":2,"Гродно":2,"Витебск":2,"Могилёв":2,"Бобруйск":2,"Вильнюс":3,"Каунас":3,"Клайпеда":3,"Шяуляй":3,"Рига":4,"Даугавпилс":4,"Лиепая":4,"Резекне":4,"Елгава":4,"Таллин":5,"Тарту":5,"Нарва":5,"Пярну":5,"Кохтла-Ярве":5,"Калининград":6,"Советск":6,"Балтийск":6,"Черняховск":6,"Волгоград":7,"Волжский":7,"Камышин":7,"Михайловка":7,"Астрахань":8,"Знаменск":8,"Киров":9,"Кирово-Чепецк":9,"Вятские Поляны":9,"Самара":10,"Тольятти":10,"Сызрань":10,"Новокуйбышевск":10,"Чапаевск":10,"Саратов":11,"Энгельс":11,"Балаково":11,"Балашов":11,"Ульяновск":12,"Димитровград":12,"Екатеринбург":13,"Челябинск":13,"Магнитогорск":13,"Тюмень":13,"Курган":13,"Пермь":13,"Уфа":13,"Стерлитамак":13,"Салават":13,"Ижевск":13,"Нижний Тагил":13,"Сургут":13,"Нижневартовск":13,"Ханты-Мансийск":13,"Надым":13,"Ноябрьск":13,"Омск":14,"Исилькуль":14,"Калачинск":14,"Новосибирск":15,"Бердск":15,"Искитим":15,"Карасук":15,"Барабинск":15,"Барнаул":16,"Бийск":16,"Рубцовск":16,"Алейск":16,"Славгород":16,"Томск":17,"Северск":17,"Стрежевой":17,"Асино":17,"Кемерово":18,"Новокузнецк":18,"Прокопьевск":18,"Междуреченск":18,"Белово":18,"Ленинск-Кузнецкий":18,"Красноярск":19,"Норильск":19,"Ачинск":19,"Канск":19,"Железногорск":19,"Лесосибирск":19,"Минусинск":19,"Кызыл":19,"Абакан":19,"Черногорск":19,"Саяногорск":19,"Шарыпово":19,"Иркутск":20,"Ангарск":20,"Братск":20,"Улан-Удэ":20,"Северобайкальск":20,"Усть-Илимск":20,"Шелехов":20,"Гусиноозёрск":20,"Кяхта":20,"Чита":21,"Краснокаменск":21,"Нерчинск":21,"Борзя":21,"Якутск":22,"Нерюнгри":22,"Алдан":22,"Покровск":22,"Ленск":22,"Владивосток":23,"Уссурийск":23,"Находка":23,"Артём":23,"Хабаровск":23,"Комсомольск-на-Амуре":23,"Амурск":23,"Советская Гавань":23,"Биробиджан":23,"Облучье":23,"Дальнереченск":23,"Спасск-Дальний":23,"Южно-Сахалинск":24,"Корсаков":24,"Холмск":24,"Оха":24,"Долинск":24,"Магадан":25,"Сусуман":25,"Сокол":25,"Ола":25,"Петропавловск-Камчатский":26,"Елизово":26,"Вилючинск":26,"Анадырь":27,"Певек":27,"Билибино":27,"Алматы":28,"Талдыкорган":28,"Усть-Каменогорск":28,"Семей":28,"Караганда":28,"Балхаш":28,"Жезказган":28,"Тараз":28,"Шымкент":28,"Каскелен":28,"Есик":28,"Кызылорда":29,"Байконур":29,"Аральск":29,"Актобе":30,"Уральск":30,"Кандыагаш":30,"Атырау":31,"Кульсары":31,"Актау":32,"Жанаозен":32,"Форт-Шевченко":32,"Ташкент":33,"Самарканд":33,"Бухара":33,"Фергана":33,"Андижан":33,"Наманган":33,"Коканд":33,"Нукус":33,"Карши":33,"Термез":33,"Джизак":33,"Гулистан":33,"Чирчик":33,"Алмалык":33,"Ангрен":33,"Навои":33,"Ашхабат":34,"Туркменабат":34,"Дашогуз":34,"Мары":34,"Балканабат":34,"Душанбе":35,"Худжанд":35,"Куляб":35,"Хорог":35,"Турсунзаде":35,"Бишкек":36,"Ош":36,"Джалал-Абад":36,"Каракол":36,"Токмок":36,"Узген":36,"Баку":37,"Сумгаит":37,"Гянджа":37,"Мингечевир":37,"Шеки":37,"Ленкорань":37,"Тбилиси":38,"Кутаиси":38,"Батуми":38,"Рустави":38,"Зугдиди":38,"Гори":38,"Поти":38,"Ахалцихе":38,"Ереван":39,"Гюмри":39,"Ванадзор":39,"Эчмиадзин":39,"Капан":39,"Раздан":39};
function cityDiffMin(city, d) {
    const ep = ZONE_EPOCHS[CITY_ZONE[city]];
    let diff = ep[1];
    for (let i = 2; i < ep.length; i += 2) if (d >= ep[i]) diff = ep[i + 1];
    return diff * 60;
}

const CITY_INDEX = (() => {
    const m = {};
    for (const c in CITY_ZONE) m[c.toLowerCase()] = c;
    return m;
})();

// "МСК+2", "UTC-3", "ГМТ+5" → минут от UTC; null если не сдвиг
function explicitZoneMinutes(s) {
    const m = s.toLowerCase().match(/^(мск|москв[а-яё]*|utc|gmt|гмт|гринвич|гринуич)(?:\s*([+-])\s*(\d{1,2}))?$/i);
    if (!m) return null;
    const base = m[1].startsWith("мск") || m[1].startsWith("москв") ? 3 : 0;
    return (base + (m[2] === "+" ? 1 : -1) * Number(m[3] || 0)) * 60;
}

function zoneDiff(place, date) {
    const zone = (place || '').trim();
    const explicit = explicitZoneMinutes(zone);
    if (explicit !== null) return explicit - 180;
    const city = CITY_INDEX[zone.toLowerCase()];
    return city ? cityDiffMin(city, date) : 0;
}

// 1: имя; 2-4: дата рождения (месяц/день могут отсутствовать: «1663» →
// 1663-01-01, «1663-07» → 1663-07-01), 5: «~»/«<»/«>» — квалификатор
// (EST/BEF/AFT), 6-7: время, 8: место/зона в скобках,
// 9-15: то же для смерти —
// необязательный второй хвост; 16: хвост строки — примечание целиком (титулы
// не выделяем). Неполная дата — примерная; «~»/«<»/«>» за датой —
// квалификатор EST/BEF/AFT: юбилеи по abt!=0 не оповещаются; «1954» и сам
// по себе примерный (год без месяца/дня).
// Скобки сразу за датой/временем — место (PLAC): известный город — время
// пересчитывается по его зоне, неизвестный — время московское; без времени —
// 12:00 в одиночном триггере, неизвестно при импорте росписи/GEDCOM.
// «МСК+2»/«UTC+5» только в скобках: сохраняются как PLAC.
// Скобки в хвосте (не сразу за датой) — примечание.
// «^» — маркер примечания: разбор идёт до первого «^», всё после него —
// примечание дословно (дата в его начале — не дата смерти).
// сепаратор даты может быть «_» — маркер показанного нового стиля (шапка
// юбилея печатает даты ≤ 1918-02-13 с «_»; разбор конвертирует их в
// хранимый старый стиль, см. parseDateGroups)
const DATE_TAIL = "(\\d{4})([-./_](?:\\d{2}))?([-./_](?:\\d{2}))?([?=~<>])?(?:\\s+(\\d{1,2})(?:[:.\\u0433](\\d{2}))?)?\\s*(?:\\(\\s*([^)]+?)\\s*\\))?";
const TRIGGER_RE = new RegExp("^(.+?)\\s+" + DATE_TAIL + "(?:\\s+" + DATE_TAIL + ")?(?:\\s+(.+))?\\s*$", "iu");
// Only the birth field of a marked export may contain a display hyphen.
const EXPORT_PERSON_RE = new RegExp(TRIGGER_RE.source.replace(DATE_TAIL,
    DATE_TAIL.replace("(\\d{4})", "(\\d{4})(?:-(?=\\s|$))?")), "iu");
// Семья: дата (место свадьбы) дата развода (место развода), без времени/зоны.
// Каждое место относится к непосредственно предшествующей дате.
// «^» — маркер примечания (как в TRIGGER_RE): после него — дословно
const WDATE = "(\\d{4})(?:[-./](\\d{2}))?(?:[-./](\\d{2}))?([?=~<>])?";
const WEDDING_RE = new RegExp("^" + WDATE + "(?:\\s*\\(([^)]*)\\))?(?:\\s+" + WDATE + ")?(?:\\s*\\(([^)]*)\\))?(?:\\s+(.+))?\\s*$", "iu");

// abt — квалификатор×гранулярность, abt = Q*3 + G: G — гранулярность
// (день=0, месяц=1, год=2), Q — квалификатор (нет=0, ABT=1, CAL=2, BEF=3,
// AFT=4, EST=5). «6 MAY 1234» → 0, «MAY 1234» → 1, «1234» → 2, «ABT …» →
// 3–5, «CAL …» → 6–8, «BEF …» → 9–11, «AFT …» → 12–14, «EST …» → 15–17.
// Точная дата — undefined (в БД 0); юбилеи по любому abt!=0 не оповещаются
const ABT_Q = { abt: 1, cal: 2, bef: 3, aft: 4, est: 5 };
// Суффиксы текстового экспорта симметричны approxOut: ABT/CAL/EST/BEF/AFT.
const ABT_SUF = { "?": 1, "=": 2, "~": 5, "<": 3, ">": 4 };
const abtOf = (g, q) => { const a = (q || 0) * 3 + (g || 0); return a || undefined; };

// разобрать одну группу «дата [~|<|>] [время] [(зона)]» из групп m[gi..gi+6];
// месяц/день могут отсутствовать («1663» → 1663-01-01, «1663-07» → 1663-07-01);
// abt — квалификатор×гранулярность (см. abtOf выше); точная дата — undefined;
// сепаратор «_» у полной даты — показанный новый стиль: конвертируем в
// хранимый старый (копипаст шапки юбилея находит ту же запись, не плодит дубль)
function parseDateGroups(m, gi, what, preserveUnknownTime = false) {
    const hasMo = m[gi + 1] !== undefined, hasDd = m[gi + 2] !== undefined;
    const ns = hasMo && hasDd && m[gi + 1][0] === "_" && m[gi + 2][0] === "_";
    const abt = abtOf(!hasMo ? 2 : !hasDd ? 1 : 0, ABT_SUF[m[gi + 3]]);
    const y = Number(m[gi]), mo = hasMo ? Number(m[gi + 1].slice(1)) : 1, dd = hasDd ? Number(m[gi + 2].slice(1)) : 1;
    if (y < 1000 || y > 9999) return { error: "некорректный год" + what + ": " + m[gi] };
    if (mo < 1 || mo > 12 || dd < 1 || dd > 31)
        return { error: "некорректная дата" + what + ": " + m[gi] + (m[gi + 1] ?? "") + (m[gi + 2] ?? "") };
    const givenTime = m[gi + 4] !== undefined;
    let hh = 12, mm = 0;
    if (givenTime) {
        hh = Number(m[gi + 4]);
        mm = m[gi + 5] !== undefined ? Number(m[gi + 5]) : 0;
        if (hh > 23 || mm > 59) return { error: "некорректное время" + what + ": " + m[gi + 4] + (m[gi + 5] || "") };
    }
    const zoneParens = m[gi + 6] !== undefined;
    const zone = (m[gi + 6] || "").trim();
    const hasZone = !!zone;
    let zoneLabel = "";
    let city = null;
    if (hasZone) {
        const explicit = explicitZoneMinutes(zone);
        if (explicit !== null) {
            // explicit — абсолютное смещение от UTC; cityDiffMin даёт смещение
            // относительно МСК, приводим к нему: UTC+0 12:30 → МСК 15:30.
            zoneLabel = zone;
            city = zone;
        } else if (CITY_INDEX[zone.toLowerCase()]) {
            city = CITY_INDEX[zone.toLowerCase()];
            zoneLabel = city;
        } else if (zoneParens) {
            // место не из списка — PLAC целиком, время считается московским
            city = zone;
        } else {
            return { error: "не знаю места «" + zone + "» — укажите город из списка приложения или сдвиг вида МСК+2 / UTC+5" };
        }
    }
    const pad = (x, l) => String(x).padStart(l, "0");
    const srcD = y + "-" + pad(mo, 2) + "-" + pad(dd, 2);
    const rec = eventToMsk({ date: ns ? oldStyleDate(srcD) : srcD, plac: city,
        time: givenTime || (hasZone && !preserveUnknownTime) ? pad(hh, 2) + ':' + pad(mm, 2) : undefined });
    // A default noon used for a standalone zoned trigger is not an input time.
    if (!givenTime) { delete rec.srcH; delete rec.srcM; }
    const note = zoneLabel && (givenTime || !preserveUnknownTime)
        ? zoneLabel + " " + pad(hh, 2) + ":" + pad(mm, 2) + " → МСК " + pad(rec.h, 2) + ":" + pad(rec.m, 2)
            + (rec.d !== srcD ? " " + rec.d : "")
        : "";
    // Исходное местное время для вложенного DATE/3 TIME.
    const src = givenTime ? { srcH: hh, srcM: mm } : {};
    return { rec: Object.assign(rec, src), abt, note, city, tailNote: "" };
}

// 1: имя; 2-4: дата рождения, 5-6: время, 7-8: зона; 9-15: хвост смерти; 16:
// хвост строки — примечание целиком.
// «ГГГГММДД» (8 цифр без разделителей) → «ГГГГ-ММ-ДД» — компактная форма
// триггера; «ГГГГММ» (6 цифр) → «ГГГГ-ММ» (месяц примерной даты); только
// правдоподобные даты (месяц 01–12, день 01–31), остальное число не трогаем;
// вокруг не должно быть цифр и разделителей дат/времени
function compactDates(s) {
    return s
        .replace(/(?<![\d./:-])(\d{4})(\d{2})(\d{2})(?![\d./:-])/g, (all, y, mo, dd) =>
            "01" <= mo && mo <= "12" && "01" <= dd && dd <= "31" ? y + "-" + mo + "-" + dd : all)
        .replace(/(?<![\d./:-])(\d{4})(\d{2})(?![\d./:-])/g, (all, y, mo) =>
            "01" <= mo && mo <= "12" ? y + "-" + mo : all);
}

function parseTrigger(text, preserveUnknownTime = false, exportPerson = false) {
    const deathOnly = String(text).match(/^([^\^]+?)\s+\*\s+(\d{4}.*)$/s);
    if (deathOnly) {
        const parsed = parseTrigger(deathOnly[1] + ' 2000-01-01 ' + deathOnly[2], true);
        if (parsed?.rec) {
            for (const key of ['d', 'h', 'm', 'srcH', 'srcM', 'plac', 'abt']) delete parsed.rec[key];
        }
        return parsed;
    }
    // «^» — маркер примечания: всё после первого «^» — примечание дословно
    // (не разбирается на даты); внутренние «^» сохраняются — это переносы
    // строк NOTE из гедкома (CONC/CONT → «^»); табуляции — прочь
    let hat = "";
    let s = String(text).replace(/\t/g, " ").trim();
    const hi = s.indexOf("^");
    if (hi >= 0) { hat = s.slice(hi + 1).trim(); s = s.slice(0, hi).trim(); }
    const m = compactDates(s).match(exportPerson ? EXPORT_PERSON_RE : TRIGGER_RE);
    if (!m) return null;
    if (/(?:^|\s)(?:мск|москв[а-яё]*|utc|gmt|гмт|гринвич|гринуич)(?:\s*[+-]\s*\d{1,2})?(?=\s|$)/iu.test((m[16] || '').replace(/\([^)]*\)/g, '')))
        return { error: 'укажите часовой пояс в скобках, например (UTC+5)' };
    const n = m[1].trim();
    const b = parseDateGroups(m, 2, "", preserveUnknownTime);
    if (b.error) return { n, error: b.error };
    const rec = Object.assign({ n }, b.rec);
    if (b.abt) rec.abt = b.abt; // примерная/квалифицированная ДР (abt!=0) — юбилеи не оповещаются
    if (b.city) rec.plac = b.city; // место — только для гедком (PLAC)
    let tailNote = (b.tailNote || ""); // скобки после даты рождения
    let note = b.note;
    if (m[9] !== undefined) { // хвост смерти — только для гедком (DEAT),
        // результат события (юбилеи) не меняет
        const s = parseDateGroups(m, 9, " смерти", preserveUnknownTime);
        if (s.error) return { n, error: s.error };
        rec.dd = s.rec.d;
        if (s.abt) rec.dabt = s.abt;
        if (s.rec.h !== undefined) { rec.dh = s.rec.h; rec.dm = s.rec.m; }
        if (s.rec.srcH !== undefined) { rec.dsrcH = s.rec.srcH; rec.dsrcM = s.rec.srcM; }
        if (s.city) rec.plac2 = s.city; // место хвоста: развод для «Иван+Мария»
        if (s.tailNote) tailNote = (tailNote ? tailNote + " " : "") + s.tailNote;
    }
    if (m[16] || tailNote) tailNote = (tailNote + " " + (m[16] || "")).trim();
    if (hat) tailNote = (tailNote ? tailNote + " " : "") + hat;
    return { rec, note, tail: tailNote };
}

// ============================== ГЕДКОМ-ИМПОРТ ==============================
// «10 MAY 1985» → {iso:"1985-05-10"}; «MAR 1985» → {iso:"1985-03-01", abt:1};
// «1985» → {iso:"1985-01-01", abt:2} (неполная дата — первым числом известного
// месяца/года); квалификатор ABT/EST/CAL/BEF/AFT даёт свой Q в abt = Q*3+G
// (см. abtOf выше): юбилеи по abt!=0 не оповещаются
const GED_MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
function gdateToISO(s) {
    const t0 = String(s).trim();
    const mq = t0.match(/^(abt|est|cal|bef|aft)\s+/i);
    const t = mq ? t0.slice(mq[0].length) : t0;
    const q = mq ? ABT_Q[mq[1].toLowerCase()] : 0;
    let m = t.match(/(\d{1,2})\s+([A-Za-z]{3})\.?\s+(\d{4})/);
    if (m) {
        const mo = GED_MONTHS[m[2].toUpperCase()];
        return mo ? { iso: m[3] + "-" + String(mo).padStart(2, "0") + "-" + String(m[1]).padStart(2, "0"), abt: abtOf(0, q) } : null;
    }
    m = t.match(/^([A-Za-z]{3})\.?\s+(\d{4})$/);
    const mo = m && GED_MONTHS[m[1].toUpperCase()];
    if (mo) return { iso: m[2] + "-" + String(mo).padStart(2, "0") + "-01", abt: abtOf(1, q) };
    return /^\d{4}$/.test(t) ? { iso: t + "-01-01", abt: abtOf(2, q) } : null;
}

// Валидный гедком → { indis, fams }; BURI также даёт дату/место смерти,
// если соответствующее поле DEAT отсутствует.
const gedText = value => String(value).replace(/#/g, "№");
function decodeGedcom(bytes, fatal = false) {
    // GEDCOM header tags and charset names are ASCII in both supported encodings.
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    let offset = bom;
    for (let header = false; offset < bytes.length;) {
        let end = bytes.indexOf(10, offset);
        if (end < 0) end = bytes.length;
        const prefix = String.fromCharCode(...bytes.subarray(offset, Math.min(end, offset + 256))).trim();
        offset = end + 1;
        if (/^0\s+HEAD$/i.test(prefix)) { header = true; continue; }
        if (/^0\s/.test(prefix)) break;
        const char = header && prefix.match(/^1\s+CHAR\s+(\S+)/i);
        if (!char) continue;
        if (char[1].toUpperCase() === 'UTF-8') break;
        const table = 'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—�™љ›њќћџ' +
            '\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕї';
        let text = '';
        for (let i = bom; i < bytes.length; i++) {
            const b = bytes[i];
            text += b < 128 ? String.fromCharCode(b) : b < 192 ? table[b - 128] : String.fromCharCode(b + 848);
        }
        return text;
    }
    return new TextDecoder('utf-8', { fatal }).decode(bytes);
}
const gedLabels = { TITL: "Титул", CAST: "Сословие", OCCU: "Занятие", RESI: "Жил", BURI: "Похоронен", EVEN: "Событие",
    BIRT: "Рождение", DEAT: "Смерть", MARR: "Свадьба", DIV: "Развод", CAUS: "Причина смерти" };
const primaryPerson = new Set(['BIRT', 'DEAT']);
const primaryFamily = new Set(['MARR', 'DIV']);
const isPrimary = tag => primaryPerson.has(tag) || primaryFamily.has(tag);
const eventHasValue = tag => ['TITL', 'CAST', 'OCCU', 'EVEN'].includes(tag);
const mapBase = 'https://ya.ru/maps/?';
const mapUrl = ({ lat, lon }) => `${mapBase}pt=${lon},${lat}&z=13`;
const signedCoord = (value, axes, max) => {
    const m = value.match(/^([NSEW])(\d{1,3}(?:\.\d{1,40})?)$/i);
    return m && axes.includes(m[1].toUpperCase()) && Number(m[2]) <= max
        ? (m[1].toUpperCase() === axes[1] ? '-' : '') + m[2] : null;
};
function mapTail(note) {
    const m = note.match(/(?:^|\s)https:\/\/ya\.ru\/maps\/\?pt=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)&z=13$/);
    if (!m || Math.abs(Number(m[1])) > 180 || Math.abs(Number(m[2])) > 90) return { note };
    return { note: note.slice(0, m.index).trimEnd(), map: { lat: m[2], lon: m[1] } };
}
function eventMapLink(place, date, map) {
    if (map) return { label: '(' + (place || `${map.lat}, ${map.lon}`) + ')', href: mapUrl(map) };
    if (place && Number(date?.slice(0, 4)) > 1920)
        return { label: '(' + place + ')', href: mapBase + 'text=' + encodeURIComponent(place.toWellFormed()) };
    return null;
}
const eventText = value => (value || "").replace(/[()]/g, "").trim();
const periodTag = { "[": "FROM", "]": "TO" };
const eventDateToken = token => {
    const m = compactDates(token).match(/^(\d{4})(?:[-./_](0[1-9]|1[0-2])(?:[-./_](0[1-9]|[12]\d|3[01]))?)?([?=~<>\[\]])?$/);
    return m && { iso: [m[1], m[2] || "01", m[3] || "01"].join("-"),
        abt: abtOf(m[3] ? 0 : m[2] ? 1 : 2, ABT_SUF[m[4]]), period: periodTag[m[4]] ? m[4] : undefined };
};
function eventGedDates(value) {
    const match = value.match(/^FROM\s+(.+?)\s+TO\s+(.+)$/i);
    const single = match ? null : value.match(/^(FROM|TO)\s+(.+)$/i);
    const parts = match ? match.slice(1) : [single ? single[2] : value];
    const dates = parts.map(part => eventDateToken(part) ||
        (/^(?:(?:ABT|EST|CAL|BEF|AFT)\s+)?(?:(?:0?[1-9]|[12]\d|3[01])\s+[A-Z]{3}\.?\s+|[A-Z]{3}\.?\s+)?\d{4}$/i.test(part) ? gdateToISO(part) : null));
    if (dates.some(d => !d)) return [];
    if (!match && !single) return dates;
    if (dates.some(d => d.period || d.abt >= 3)) return [];
    return dates.map((d, i) => ({ ...d, period: i || single?.[1].toUpperCase() === "TO" ? "]" : "[" }));
}
function eventGedDate({ iso, abt = 0, period }) {
    const [y, mo, dd] = iso.split("-");
    const precision = abt % 3;
    const qualifier = periodTag[period] || Object.keys(ABT_Q).find(k => ABT_Q[k] === Math.floor(abt / 3))?.toUpperCase();
    return (qualifier ? qualifier + " " : "") + (precision === 0 ? Number(dd) + " " : "")
        + (precision < 2 ? Object.keys(GED_MONTHS)[Number(mo) - 1] + " " : "") + y;
}
function eventNoteText(tag, value, date, place, note) {
    // Protect standalone dates in a literal VALUE; NOTE is never scanned after its boundary.
    value = value.replace(/\S+/g, word => eventDateToken(word) || word.startsWith("\\") ? "\\" + word : word);
    const boundary = !place && note && (note.startsWith('(') || (!date && (eventHasValue(tag) || eventDateToken(note.split(/\s/, 1)[0]))));
    return [value, date && (approxOut(date.iso, date.abt) + (date.period || "")), place || boundary ? "(" + place + ")" : "", note].filter(Boolean).join(" ");
}
function parseEventNote(part) {
    const m = part.match(/^([^:]+): (.*)$/u);
    if (!m) return null;
    const [, label, body] = m, tag = Object.keys(gedLabels).find(k => gedLabels[k] === label);
    if (!tag) return null;
    if (tag === 'CAUS') return { tag, value: body };
    let value = "", date, offset = 0, valueEnd = 0;
    for (const token of body.matchAll(/\S+/g)) {
        if (token[0].startsWith("(")) break;
        date = eventDateToken(token[0]);
        if (date) { offset = token.index + token[0].length; break; }
        if (!eventHasValue(tag)) break;
        valueEnd = offset = token.index + token[0].length;
    }
    if (eventHasValue(tag)) {
        value = body.slice(0, valueEnd).trim().replace(/(^|\s)\\(?=\S)/g, "$1");
    }
    let note = body.slice(offset).trimStart(), place = "", placeStart = -1;
    if (note.startsWith("(")) {
        let depth = 0;
        for (let i = 0; i < note.length; i++) {
            if (note[i] === "(") depth++;
            else if (note[i] === ")" && --depth === 0) {
                placeStart = part.length - note.length + 1;
                place = note.slice(1, i);
                note = note.slice(i + 1).trimStart();
                break;
            }
        }
    }
    const details = mapTail(note);
    return { tag, value, date, place, ...details, placeStart, noteStart: part.length - note.length };
}

const dateYearAbt = (abt = 0) => Math.floor(abt / 3) * 3 + 2;

function hideEventNotes(note) {
    if (!note) return undefined;
    const parts = note.split('^').flatMap(part => {
        const event = parseEventNote(part);
        if (!event) return [];
        const { tag, value, date, place, map } = event;
        const text = eventNoteText(tag, value, date && { ...date, abt: dateYearAbt(date.abt) }, place, map ? mapUrl(map) : '');
        return text ? [gedLabels[tag] + ': ' + text] : [];
    });
    return parts.length ? parts.join('^') + '^' : undefined;
}
const utf8Size = c => c.codePointAt(0) <= 0x7f ? 1 : c.codePointAt(0) <= 0x7ff ? 2 : c.codePointAt(0) <= 0xffff ? 3 : 4;
function gedPrefix(value, bytes, chars = Infinity) {
    let out = "", count = 0;
    for (const c of value) {
        const size = utf8Size(c);
        if (size > bytes || count >= chars) break;
        out += c; bytes -= size; count++;
    }
    return out;
}
function gedShortLine(prefix, value, chars = Infinity) {
    const budget = 254 - prefix.length;
    const full = gedPrefix(value, budget, chars);
    return prefix + (full === value ? full : gedPrefix(value, budget - 3, chars - 1) + "…");
}
// Shared by both transports. Caret segments with reserved labels restore INDI attributes.
function gedEventDetails(place, note, map) {
    const out = [];
    if (place || map) out.push(place ? gedShortLine('2 PLAC ', place, 120) : '2 PLAC');
    if (map) {
        const coord = (v, positive, negative) => v.startsWith('-') ? negative + v.slice(1) : positive + v;
        out.push('3 MAP', '4 LATI ' + coord(map.lat, 'N', 'S'), '4 LONG ' + coord(map.lon, 'E', 'W'));
    }
    if (note) out.push(gedShortLine('2 NOTE ', note));
    return out;
}
function gedNoteLines(note, person = true, record, recordStart = 0) {
    if (!note) return [];
    const out = [], parts = String(note).split("^");
    let continuing = false, structured = false;
    for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        const parsed = /^Смерть:(?:\s+Y)?$/iu.test(part.trim()) ? null : parseEventNote(part);
        const event = parsed && (person ? !primaryFamily.has(parsed.tag) : primaryFamily.has(parsed.tag)) ? parsed : null;
        if (event) {
            continuing = false; structured = true;
            const { tag, value, date, place, note, map } = event;
            if (isPrimary(tag) || tag === 'CAUS') {
                const target = tag === 'CAUS' ? 'DEAT' : tag;
                const lines = record || out;
                let start = lines.indexOf('1 ' + target, recordStart);
                if (start < 0 && (target === 'DEAT' || target === 'DIV')) start = lines.indexOf('1 ' + target + ' Y', recordStart);
                if (start < 0) {
                    start = lines.length;
                    lines.push('1 ' + target);
                    if (date) lines.push('2 DATE ' + eventGedDate(date));
                }
                let end = start + 1;
                while (end < lines.length && /^[2-9] /.test(lines[end])) end++;
                if (tag === 'CAUS') lines.splice(end, 0, gedShortLine('2 CAUS ', value, 90));
                else {
                    let plac = start + 1;
                    while (plac < end && !/^2 PLAC(?: |$)/.test(lines[plac])) plac++;
                    if (plac === end) plac = -1;
                    const details = gedEventDetails(plac < 0 ? place : '', note, map);
                    if (plac < 0) lines.splice(end, 0, ...details);
                    else {
                        if (note) lines.splice(end, 0, details.pop());
                        if (map) lines.splice(plac + 1, 0, ...details.slice(1));
                    }
                }
                continue;
            }
            out.push(value && tag !== "EVEN" ? gedShortLine("1 " + tag + " ", value, tag === "TITL" ? 120 : 90) : "1 " + tag);
            if (tag === "EVEN" && value) out.push(gedShortLine("2 TYPE ", value, 90));
            if (date) out.push("2 DATE " + eventGedDate(date));
            out.push(...gedEventDetails(place, note, map));
            continue;
        }
        if (structured && index === parts.length - 1 && !part) continue;
        structured = false;
        let rest = part, prefix = continuing ? "2 CONT " : "1 NOTE ";
        do {
            let chunk = gedPrefix(rest, 254 - prefix.length);
            if (chunk.length < rest.length) {
                const space = chunk.lastIndexOf(" ");
                if (space >= 0) chunk = chunk.slice(0, space + 1);
            }
            out.push(prefix + chunk);
            rest = rest.slice(chunk.length); prefix = "2 CONC ";
        } while (rest);
        continuing = true;
    }
    return out;
}
function parseGedcom(text) {
    // строки не тримировать целиком: хвостовые пробелы строки принадлежат
    // значению (GEDCOM: «Иванов » + 2 CONC «Иван» → «Иванов Иван»), ведущий
    // отступ срезается; табуляции — прочь (росписи из Excel-CSV не ломают
    // грамматику)
    const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.replace(/^[ \t]+/, "").replace(/\t/g, " "));
    if (!lines.some(l => /^0\s+HEAD\b/i.test(l))) return null;
    if (!lines.some(l => /^1\s+(?:GEDC|FAM|INDI)\b/i.test(l) || /@\s+(?:INDI|FAM)\s*$/i.test(l))) return null;
    const indis = new Map(), fams = new Map();
    let cur = null, curTag = null, entry = null, continuationLevel = null;
    const parents = [];
    const tails = new Map(), deathMaps = new Set();
    const flush = () => {
        if (!entry) return;
        const { tag, value, dates, place, notes, map, cause } = entry;
        if (!tails.has(cur)) tails.set(cur, []);
        const segments = tails.get(cur);
        const push = (tag, text) => segments.push({ value: gedLabels[tag] + ': ' + text, structured: true });
        if (tag === "NOTE") segments.push({ value, structured: false });
        else {
            const note = isPrimary(tag) ? notes.join(' ').replace(/\^/g, ' ').trim() : eventText(notes.join(' '));
            const url = map?.lat && map?.lon ? mapUrl(map) : '';
            if (tag === 'DEAT' && url) deathMaps.add(cur);
            if (!isPrimary(tag) || note || url) {
                for (const date of dates?.length ? dates : [null]) {
                    const text = eventNoteText(tag, eventText(value), date, place || '', [note, url].filter(Boolean).join(' '));
                    if (text) push(tag, text);
                }
            }
            if (cause) push('CAUS', cause.trim());
        }
        entry = null;
    };
    for (const l of lines) {
        const m = l.match(/^(\d)\s+(?:@([^@]+)@\s+)?([A-Za-z]+)?(?:\s(.*))?$/);
        if (!m) continue;
        const lvl = Number(m[1]), xref = m[2], tag = (m[3] || "").toUpperCase(), val = (m[4] || "").trim();
        parents.length = lvl;
        const parent = parents[lvl - 1];
        parents[lvl] = tag;
        const continuation = lvl === continuationLevel && (tag === "CONC" || tag === "CONT");
        if (!continuation) continuationLevel = null;
        // Normalize text, never xrefs or pointer values (e.g. @I#1@).
        const valN = gedText(m[4] ?? ""); // NOTE spaces remain significant
        if (lvl <= 1) flush();
        if (lvl === 0) {
            curTag = null;
            cur = null;
            if (xref && tag === "INDI") { cur = { __xref: xref, name: "", sex: null, birt: null, deat: null, buri: null, adopFams: [] }; indis.set(xref, cur); }
            else if (xref && tag === "FAM") { cur = { __xref: xref, husb: null, wife: null, chil: [], adopted: [], marr: null, div: null }; fams.set(xref, cur); }
            continue;
        }
        if (!cur) continue;
        if (lvl === 1) curTag = tag;
        if (lvl === 1) {
            if (tag === "NAME") cur.name = valN.replace(/\/(.*?)\//g, "$1").trim().replace(/\s+/g, " ");
            else if (tag === "SEX") cur.sex = /^F/i.test(val) ? "F" : /^M/i.test(val) ? "M" : null;
            else if ((cur.adopFams ? primaryPerson : primaryFamily).has(tag)) {
                cur[tag.toLowerCase()] ||= {};
                if (tag === 'DEAT' && (!val || /^y$/i.test(val))) cur.deat.yes = true;
                if (tag === 'DIV' && (!val || /^y$/i.test(val))) cur.div.yes = true;
                entry = { tag, notes: [] };
            }
            else if (cur.adopFams && Object.hasOwn(gedLabels, tag) && !isPrimary(tag) && tag !== 'CAUS') {
                if (tag === "BURI") cur.buri = cur.buri || {};
                entry = { tag, value: eventHasValue(tag) && tag !== "EVEN" ? valN : "", notes: [] };
            }
            else if (tag === "NOTE") {
                entry = { tag, value: valN };
                continuationLevel = 2;
            }
            else if (tag === "HUSB" || tag === "WIFE" || tag === "CHIL") {
                const r = val.match(/@([^@]+)@/);
                if (r) {
                    if (tag === "CHIL") { cur.chil.push(r[1]); cur.lastChil = r[1]; }
                    else cur[tag.toLowerCase()] = r[1];
                }
            } else if (tag === "ADOP") cur.adop = true;
        } else if (lvl === 2 && tag === "PEDI" && /adopt/i.test(val)) {
            if (curTag === "CHIL" && cur.lastChil && !cur.adopted.includes(cur.lastChil)) cur.adopted.push(cur.lastChil);
        } else if (lvl === 2 && tag === "FAMC" && curTag === "ADOP") {
            const r = val.match(/@([^@]+)@/);
            if (r && cur.adopFams && !cur.adopFams.includes(r[1])) cur.adopFams.push(r[1]);
        } else if (lvl === 2 && tag === "TYPE" && entry?.tag === "EVEN") {
            entry.value = valN;
        } else if (lvl === 2 && tag === "DATE" && entry?.notes && !isPrimary(entry.tag)) {
            const dates = eventGedDates(val);
            if (!dates.length) continue;
            entry.dates = dates;
            if (entry.tag === "BURI") {
                const d = dates.at(-1);
                cur.buri.date = d.iso;
                // The derived DEAT has no period qualifiers; keep its existing bound approximation.
                cur.buri.abt = d.period ? abtOf((d.abt || 0) % 3, d.period === "[" ? ABT_Q.aft : ABT_Q.bef) : d.abt;
            }
        } else if (lvl === 2 && tag === "DATE") {
            const g = gdateToISO(val);
            if (!g) continue;
            if (isPrimary(curTag) && entry?.notes) entry.dates = [g];
            if (curTag === "BIRT" && cur.birt) { cur.birt.date = g.iso; if (g.abt) cur.birt.abt = g.abt; }
            else if (curTag === "DEAT" && cur.deat) { cur.deat.date = g.iso; if (g.abt) cur.deat.abt = g.abt; }
            else if (curTag === "MARR" && cur.marr) { cur.marr.date = g.iso; if (g.abt) cur.marr.abt = g.abt; }
            else if (curTag === "DIV" && cur.div) { cur.div.date = g.iso; if (g.abt) cur.div.abt = g.abt; }
        } else if (lvl === 3 && tag === "TIME" && parent === "DATE") {
            const time = val.match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
            if (time && Number(time[1]) < 24 && Number(time[2]) < 60 && (time[3] === undefined || Number(time[3]) < 60)) {
                const value = time[1].padStart(2, '0') + ':' + time[2];
                if (curTag === "BIRT" && cur.birt?.date) cur.birt.time = value;
                else if (curTag === "DEAT" && cur.deat?.date) cur.deat.time = value;
            }
        } else if (lvl === 2 && tag === "PLAC") {
            const place = eventText(valN);
            if (entry?.notes) { entry.place = place; entry.map = null; }
            if (curTag === "BIRT" && cur.birt) cur.birt.plac = place;
            else if (curTag === "DEAT" && cur.deat) cur.deat.plac = place;
            else if (curTag === "BURI" && cur.buri) cur.buri.plac = place;
            else if (curTag === "MARR" && cur.marr) cur.marr.plac = place;
            else if (curTag === "DIV" && cur.div) cur.div.plac = place;
        } else if (lvl === 3 && tag === 'MAP' && entry?.notes && (parent === 'PLAC' || parent === undefined)) {
            entry.map = {};
        } else if (lvl === 4 && parent === 'MAP' && entry?.map && (parents[2] === 'PLAC' || parents[2] === undefined)) {
            if (tag === 'LATI') entry.map.lat = signedCoord(val, 'NS', 90);
            if (tag === 'LONG') entry.map.lon = signedCoord(val, 'EW', 180);
        } else if (lvl === 2 && tag === 'CAUS' && entry?.tag === 'DEAT' && val) {
            entry.cause = valN.replace(/\^/g, ' ');
            continuationLevel = 3;
        } else if (continuation && lvl === 3 && parents[2] === 'CAUS' && entry?.cause) {
            entry.cause += (tag === 'CONT' ? ' ' : '') + valN.replace(/\^/g, ' ');
        } else if (lvl === 2 && tag === "NOTE" && entry?.notes) {
            entry.notes.push(valN);
            continuationLevel = 3;
        } else if (continuation && lvl === 3 && entry?.notes?.length) {
            entry.notes[entry.notes.length - 1] += (tag === "CONT" ? " " : "") + valN;
        } else if (continuation && lvl === 2 && entry?.tag === "NOTE") {
            entry.value += (tag === "CONT" ? "^" : "") + valN;
        }
    }
    flush();
    for (const [record, segments] of tails) {
        if (segments.length) record.note = segments.map(s => s.value).join("^") + (segments.at(-1).structured ? "^" : "");
    }
    // похороны → смерть: дата/место, когда своей смерти нет (или нет места)
    for (const ind of indis.values()) {
        const b = ind.buri;
        if (!b || (!b.date && !b.plac)) continue;
        ind.deat = ind.deat || {};
        if (!ind.deat.date && b.date) {
            ind.deat.date = b.date;
            if (b.abt) ind.deat.abt = b.abt;
        }
        if (!ind.deat.plac && b.plac && !deathMaps.has(ind)) ind.deat.plac = b.plac;
    }
    if (!indis.size && !fams.size) return null;
    return { indis: [...indis.values()], fams: [...fams.values()] };
}

// статистика гедкома для вопроса при дропе файла: сколько импортировалось бы
// (условия подсчёта — как в importGedcom): именованные с датой — всегда,
// бездатные именованные — только упомянутые в семьях (супруг/ребёнок)
function gedStats(g) {
    const famRefs = new Set();
    for (const f of g.fams) {
        if (f.husb) famRefs.add(f.husb);
        if (f.wife) famRefs.add(f.wife);
        for (const cx of f.chil) famRefs.add(cx);
    }
    const have = new Set();
    let persons = 0;
    for (const ind of g.indis) {
        if (!ind.name) continue;
        if (!(ind.birt && ind.birt.date) && !famRefs.has(ind.__xref)) continue;
        persons++;
        have.add(ind.__xref);
    }
    let links = 0;
    for (const f of g.fams)
        for (const cx of f.chil) if (have.has(cx)) links++;
    return { persons, fams: g.fams.length, links };
}

// Чистый каскад оценок: входные ДР неизменны, оценочные ДР и ошибки общие для ВК/ТГ.
function gedFictiveDates(g, famRefs, resolved) {
    const dateOf = new Map();
    const people = new Map();
    // Календарное значение нужно для сравнения; точность задаёт экспорт EST.
    const eventDate = (event, date = event?.date) => date ? { date, precision: (event.abt ?? 0) % 3 } : null;
    for (const ind of g.indis) {
        if (!ind.name) continue;
        people.set(ind.__xref, ind);
        if (ind.birt?.date) dateOf.set(ind.__xref, eventDate(ind.birt, resolved.get(ind.__xref) || ind.birt.date));
        else if (famRefs.has(ind.__xref)) dateOf.set(ind.__xref, null);
    }
    const minDate = { date: '0001-01-01', precision: 0 }, maxDate = { date: '9999-12-31', precision: 0 };
    const compare = (a, b) => a.date.localeCompare(b.date);
    const earliest = dates => dates.filter(Boolean).sort(compare)[0] || null;
    const latest = dates => dates.filter(Boolean).sort(compare).at(-1) || null;
    const shift = ({ date, precision }, years) => {
        const year = Number(date.slice(0, 4)) + years;
        return { date: year < 1 ? '0000-12-31' : year > 9999 ? '9999-12-32' : datePlusYears(date, years), precision };
    };
    const day = ({ date }, delta) => {
        const shifted = delta < 0 && date <= minDate.date ? '0000-12-31'
            : delta > 0 && date >= maxDate.date ? '9999-12-32'
            : new Date(Date.parse(date) + delta * 86400000).toISOString().slice(0, 10);
        return { date: shifted, precision: 0 };
    };
    const yearBefore = date => {
        const d = shift(date, -1);
        return d.date >= minDate.date && shift(d, 1).date > date.date ? day(d, -1) : d;
    };
    const byParent = new Map(), byChild = new Map(), childrenByFamily = new Map();
    const families = g.fams.map((f, i) => {
        const children = [...new Set(f.chil)].filter(x => dateOf.has(x));
        // Переставляем только детей с входными ДР, не передвигая пропуски.
        const dated = children.filter(x => dateOf.get(x)).sort((a, b) => compare(dateOf.get(a), dateOf.get(b)));
        let next = 0;
        const family = {
            xref: f.__xref || `#${i + 1}`,
            parents: [...new Set([f.husb, f.wife].filter(Boolean))],
            children: children.map(x => dateOf.get(x) ? dated[next++] : x),
            lower: f.marr?.date ? shift(eventDate(f.marr), 1) : null,
            upper: f.div?.date ? shift(eventDate(f.div), 1) : null,
        };
        childrenByFamily.set(f, family.children);
        for (const x of family.parents) {
            if (!byParent.has(x)) byParent.set(x, []);
            byParent.get(x).push(family);
        }
        family.children.forEach((x, index) => {
            if (!byChild.has(x)) byChild.set(x, []);
            byChild.get(x).push({ family, index });
        });
        return family;
    });
    const parentLimit = x => {
        const first = earliest((byParent.get(x) || []).flatMap(f => f.children.map(c => c === x ? null : dateOf.get(c))));
        return first ? shift(first, -20) : null;
    };
    const clamp = (anchor, lower, upper) => lower.date > upper.date ? null
        : anchor.date < lower.date ? lower : anchor.date > upper.date ? upper : anchor;
    const chooseChild = (x, anchor, fallback = false) => {
        const slots = byChild.get(x);
        const death = eventDate(people.get(x).deat);
        const limit = parentLimit(x);
        const lower = latest([minDate, ...slots.map(({ family }) => family.lower)]);
        const upper = earliest([maxDate, death, limit, ...slots.map(({ family }) => family.upper)]);
        const older = [], younger = [];
        for (const { family, index } of slots) {
            family.children.forEach((c, i) => {
                const date = dateOf.get(c);
                if (date && i !== index) (i < index ? older : younger).push(date);
            });
        }
        const orderLower = latest([lower, ...older.map(d => shift(d, 1))]);
        const orderUpper = earliest([upper, ...younger.map(yearBefore)]);
        const ordered = clamp(anchor, orderLower, orderUpper);
        if (ordered || !fallback) return ordered;
        if (lower.date <= upper.date) {
            // Ближайший вариант вне годовых окон либо проекция якоря, либо граница окна.
            const gaps = [...older, ...younger].map(d => [yearBefore(d), shift(d, 1)]);
            const target = clamp(anchor, lower, upper);
            const time = Date.parse(target.date);
            const candidates = [target, lower, upper, ...gaps.flat()]
                .filter(d => d.date >= lower.date && d.date <= upper.date && gaps.every(([a, b]) => d.date <= a.date || d.date >= b.date));
            candidates.sort((a, b) => Math.abs(Date.parse(a.date) - time) - Math.abs(Date.parse(b.date) - time) || compare(a, b));
            return candidates[0] || clamp(anchor, latest([lower, ...older.map(d => day(d, 1))]),
                earliest([upper, ...younger.map(d => day(d, -1))])) || target;
        }
        // Противоречивые события: верхняя граница жизни/поколения важнее свадьбы.
        return clamp(earliest([death, limit]) || anchor, minDate, maxDate);
    };
    const familyAnchor = (f, x) => {
        if (f.lower) return f.lower;
        const half = latest(f.parents.flatMap(p => byParent.get(p)
            .filter(other => other !== f)
            .flatMap(other => other.children.map(c => c === x ? null : dateOf.get(c)))));
        if (half) return shift(half, 1);
        const parent = latest(f.parents.map(p => p === x ? null : dateOf.get(p)));
        return parent ? shift(parent, 20) : eventDate(people.get(x).deat);
    };
    const propose = (x, anchor) => {
        if (!anchor) return false;
        const date = byChild.has(x) ? chooseChild(x, anchor) : clamp(anchor, minDate,
            latest([minDate, earliest([maxDate, parentLimit(x)])]));
        if (!date) return false;
        dateOf.set(x, date);
        return true;
    };
    const fillAnchored = () => {
        let changed;
        do {
            changed = false;
            for (const f of families) {
                const kids = f.children;
                let left = null;
                for (let start = 0; start < kids.length;) {
                    if (dateOf.get(kids[start])) { left = dateOf.get(kids[start++]); continue; }
                    let end = start + 1;
                    while (end < kids.length && !dateOf.get(kids[end])) end++;
                    let right = dateOf.get(kids[end]);
                    if (right) {
                        for (let i = end - 1; i >= start; i--) {
                            if (propose(kids[i], yearBefore(right))) {
                                right = dateOf.get(kids[i]);
                                changed = true;
                            }
                        }
                    } else {
                        for (let i = start; i < end; i++) {
                            if (propose(kids[i], left ? shift(left, 1) : familyAnchor(f, kids[i]))) {
                                left = dateOf.get(kids[i]);
                                changed = true;
                            }
                        }
                    }
                    start = end;
                }
            }
            for (const [x, date] of dateOf) {
                if (date) continue;
                const spouse = (byParent.get(x) || []).map(f => dateOf.get(f.parents.find(p => p !== x))).find(Boolean);
                if (propose(x, spouse || parentLimit(x))) changed = true;
            }
        } while (changed);
    };
    fillAnchored();
    for (const [x, slots] of byChild) {
        if (dateOf.get(x)) continue;
        const { family, index } = slots[0];
        const right = family.children.slice(index + 1).map(c => dateOf.get(c)).find(Boolean);
        const left = family.children.slice(0, index).map(c => dateOf.get(c)).findLast(Boolean);
        const anchor = right ? yearBefore(right) : left ? shift(left, 1)
            : familyAnchor(family, x) || { date: '1900-01-01', precision: 2 };
        dateOf.set(x, chooseChild(x, anchor, true));
        fillAnchored();
    }
    // Новые ДР потомков могут ограничить родителя. Сдвигаем только назад и
    // ограничиваем проходы на случай циклических родословных во входном GEDCOM.
    for (let sweep = 0; sweep < dateOf.size; sweep++) {
        let changed = false;
        for (const [x, date] of dateOf) {
            if (!date || people.get(x).birt?.date) continue;
            const limit = parentLimit(x);
            if (!limit || date.date <= limit.date) continue;
            const earlier = byChild.has(x) ? chooseChild(x, limit, true) : clamp(limit, minDate, maxDate);
            if (earlier.date < date.date) { dateOf.set(x, earlier); changed = true; }
        }
        if (!changed) break;
    }
    // Позиции CHIL подсказали якоря, но итоговый порядок задают сами даты.
    for (const { children } of families) {
        children.sort((a, b) => compare(dateOf.get(a), dateOf.get(b)));
    }
    const birthOrderErrors = [];
    for (const [x, slots] of byChild) {
        const person = people.get(x);
        if (person.birt?.date) continue;
        const birth = dateOf.get(x), limit = parentLimit(x), date = birth.date;
        for (const { family } of slots) {
            const reasons = new Set();
            for (const c of family.children) {
                const sibling = dateOf.get(c);
                if (c === x || !sibling) continue;
                const [older, younger] = sibling.date < date ? [sibling, birth] : [birth, sibling];
                if (shift(older, 1).date > younger.date) {
                    reasons.add('не выдержан годовой интервал между рождениями');
                    break;
                }
            }
            if (family.lower && date < family.lower.date) reasons.add('ДР раньше свадьбы + 1 год');
            if (family.upper && date > family.upper.date) reasons.add('ДР позже развода + 1 год');
            if (person.deat?.date && date > person.deat.date) reasons.add('ДР позже смерти');
            if (limit && date > limit.date) reasons.add('до рождения первенца меньше 20 лет');
            if (reasons.size) birthOrderErrors.push({ xref: x, name: person.name, fam: family.xref, date, reasons: [...reasons] });
        }
    }
    return { dateOf, birthOrderErrors, childrenByFamily };
}

// ====================== РОДОСЛОВНАЯ РОСПИСЬ -+= (пакетный ввод) ======================
// Одна строка — одна сущность (грамматика 2026-10-23, v2):
//   '-'×n «Имя дата [время] [зона] [дата смерти] прим» — свой мужчина
//     глубины n-1; '='×n — своя женщина;
//   «+»×n «дата (место) [дата развода (место развода)] прим» — семья глубины n−1;
//     пробел между серией + и датой означает развод без известной свадьбы;
//     вторая половина (без маркера пола) идёт следующей строкой; «+» без даты —
//     свадьба с неизвестной датой; без половины — свадьба односторонняя;
// число плюсов = число маркеров владельца (та же формула «глубина+1»);
// привязка — строго к семье владельца этой глубины на стеке, без подбора.
//   'Имя …' без маркера — вторая половина «+»-свадьбы (персона без события,
//     если без даты — не попадёт в юбилеи). Строки дат без «+» — ошибка.
// Дети пары — глубина пары+1. Пол второй половины выводится: свободный слот
// семьи — противоположный занятому; при повторном браке — замена стороны
// spouseLine. Семья может остаться с одной половиной (второй супруг
// неизвестен) — мужа не требует.
// Примечание — весь хвост после дат, целиком; «^» — явный маркер примечания:
// разбор строки идёт до первого «^», после него — примечание дословно (дата
// в его начале — не смерть/развод); внутренние «^» — переносы строк NOTE
// гедкома (CONC/CONT). Экспорт всегда пишет примечание с «^».

// одна строка древа без семантики пар: {k:'p'|'wp'|'sp'|'err', ...}
// 'wp' — строка свадьбы «+»×n (дата или пустая «+»; depth = n−1 — владелец),
// за которой вторая половина идёт следующей строкой; 'sp' — имя без маркера
// (вторая половина последней «+»-свадьбы); строка дат без «+» — ошибка
// (свадьба — «+»×n + даты)

// метка росписи РАДИУСА (chatFlatText по keys — .ged.txt третьего прицепа 🧬):
// герой посередине, радиус не несёт всех потомков героя — для резки-прививки
// такая роспись не годится. parseTree читает метку первой непустой строкой в
// tree.noGraft, cutAndGraft её отвергает; строки «#» парсер росписи пропускает
// как комментарии — на состав и обратимость росписи метка не влияет
const NOT_FOR_GRAFT = "#not for cut and graft";

function parseTreeLine(line, noGraft = false) {
    line = line.split("#", 1)[0].replace(/\t/g, " ").trim();
    const hi = line.indexOf("^");
    const name = (hi < 0 ? line : line.slice(0, hi)).trim();
    const note = hi < 0 ? "" : line.slice(hi + 1).trim();
    const trigger = raw => {
        const body = raw.split('^', 1)[0].trimEnd();
        const birthStub = /^(.+?)\s+\*(?:\s+\(([^()]*)\))?(?=\s|$)(.*)$/.exec(body);
        if (birthStub && !birthStub[1].includes('+')) {
            const [, name, birthPlace, rest] = birthStub;
            const rec = { n: name.trim() };
            if (birthPlace?.trim()) rec.plac = birthPlace.trim();
            const death = rest.trim();
            if (!death) return { rec, tail: note };
            const marker = /^\/(?:\s+\(([^()]*)\))?$/.exec(death);
            if (marker) return { rec: { ...rec, dd: undatedDeathBound(), dabt: DEAT_Y_ABT,
                ...(marker[1]?.trim() && { plac2: marker[1].trim() }) }, tail: note };
            if (/^\d{4}/.test(death)) {
                const parsed = parseTrigger(`${rec.n} * ${death}${note ? ' ^' + note : ''}`, true, noGraft);
                return parsed && !parsed.error ? { ...parsed, rec: { ...parsed.rec, ...rec } } : parsed;
            }
            return { error: 'после * укажите (место рождения), дату смерти или /' };
        }
        const undated = /^(.+?)\s+\/(?:\s+\(([^()]*)\))?$/.exec(body);
        if (!undated) return parseTrigger(raw, true, noGraft);
        const parsed = parseTrigger(undated[1], true, noGraft);
        if (!parsed || parsed.error) return parsed;
        const { rec } = parsed;
        if (rec.dd || rec.n.includes('+') || rec.d == null || parsed.tail) return parseTrigger(raw, true, noGraft);
        const place = undated[2]?.trim();
        return { rec: { ...rec, dd: undatedDeathBound(rec.d, rec.abt), dabt: DEAT_Y_ABT, ...(place && { plac2: place }) }, tail: note };
    };
    const mm = line.match(/^([-+=]+)(.*)$/);
    if (mm) {
        const run = mm[1], rest = mm[2].trim();
        if ((/^-+$/.test(run) || /^=+$/.test(run)) && rest) {
            const sex = run[0] === "-" ? "M" : "F";
            const p = trigger(rest);
            if (p && !p.error) return { k: "p", depth: run.length - 1, sex, rec: p.rec, note: p.tail || '' };
            if (p && p.error) return { k: "err", msg: p.error };
            const n = name.slice(run.length).trim();
            if (!n) return { k: "err", msg: "не задано имя персоны" };
            return { k: "p", depth: run.length - 1, sex, rec: { n }, note, nameOnly: true };
        }
        if (/^\++$/.test(run)) { // «+»×n — свадьба владельца глубины n−1;
            // пустая «+» (хвоста нет) — дата неизвестна
            if (!rest) return { k: "wp", depth: run.length - 1, rec: {}, note: "" };
            if (/^[\d^~*]/.test(rest)) {
                const b = weddingRecOf(mm[2]);
                if (b.err) return { k: "err", msg: b.err };
                return { k: "wp", depth: run.length - 1, rec: b.rec, note: b.note, xref: b.xref };
            }
            return { k: "err", msg: "свадьба — «+дата…» или «+»; вторая половина идёт следующей строкой без маркера" };
        }
        return { k: "err", msg: "непонятный маркер «" + run + "»" };
    }
    if (/^\d{4}/.test(line)) // строка дат без «+» — не свадьба (свадьба — «+дата…»)
        return { k: "err", msg: "свадьба — строка «+дата…»; строка дат без «+» не свадьба" };
    // имя без маркера — вторая половина «+»-свадьбы (пол выводится парсером)
    const p = trigger(line);
    if (p && p.error) return { k: "err", msg: p.error };
    if (p) return { k: "sp", rec: p.rec, note: p.tail || '' };
    if (!name) return { k: "err", msg: "не задано имя персоны" };
    return { k: "sp", rec: { n: name }, note, nameOnly: true };
}

// Группы 1–4: первая дата, 5: её место (включая пустое), 6–9: вторая дата,
// 10: второе место, 11: примечание. ^ завершает разбор полей.
const wdate = (m, gi, what) => {
    const y = Number(m[gi]), mo = Number(m[gi + 1] ?? "01"), dd = Number(m[gi + 2] ?? "01");
    if (y < 1000 || y > 9999) return { error: "некорректный год" + what + ": " + m[gi] };
    if (mo < 1 || mo > 12 || dd < 1 || dd > 31)
        return { error: "некорректная дата" + what + ": " + m[gi] + (m[gi + 1] ?? "") + (m[gi + 2] ?? "") };
    const pad = (x) => String(x).padStart(2, "0");
    const abt = abtOf(m[gi + 1] === undefined ? 2 : m[gi + 2] === undefined ? 1 : 0, ABT_SUF[m[gi + 3]]);
    return { d: y + "-" + pad(mo) + "-" + pad(dd), abt };
};
function weddingRecOf(s) {
    if (/^\s+\d/.test(s)) return { err: 'дату свадьбы пишите сразу после +; если она неизвестна, используйте +* перед датой развода' };
    // «^» — маркер примечания: разбор до первого «^», после него — дословно
    let hat = "";
    let t = s;
    const hi = t.indexOf("^");
    if (hi >= 0) { hat = t.slice(hi + 1).trim(); t = t.slice(0, hi); }
    const xm = t.match(/(?:^|\s)~([^\s]+)\s*$/);
    const xref = xm ? xm[1] : undefined;
    if (xm) t = t.slice(0, xm.index);
    if (!t.trim()) return { rec: {}, note: hat, xref };
    const unknownWedding = /^\s*\*(?:\s*\(([^()]*)\))?(?=\s|$)(.*)$/.exec(t);
    const dates = unknownWedding ? unknownWedding[2].trim() : t.trim();
    const marker = /(?:^|\s)\/(?:\s+\(([^()]*)\))?$/.exec(dates);
    const dated = marker ? dates.slice(0, marker.index).trimEnd() : dates;
    if (unknownWedding || marker) {
        const rec = {};
        if (unknownWedding?.[1]?.trim()) rec.plac = unknownWedding[1].trim();
        if (dated) {
            const fields = compactDates(dated).match(WEDDING_RE);
            if (!fields || fields[6] || fields[11] || fields[5] !== undefined && fields[10] !== undefined)
                return { err: 'не распознаны даты свадьбы или развода' };
            const d = wdate(fields, 1, unknownWedding ? ' развода' : ' свадьбы');
            if (d.error) return { err: d.error };
            rec[unknownWedding ? 'dd' : 'd'] = d.d;
            if (d.abt) rec[unknownWedding ? 'dabt' : 'abt'] = d.abt;
            const place = (fields[5] ?? fields[10])?.trim();
            if (place) rec[unknownWedding ? 'plac2' : 'plac'] = place;
        }
        if (marker) {
            if (rec.dd || (!unknownWedding && !rec.d)) return { err: 'для развода без даты укажите дату свадьбы или * перед /' };
            rec.dabt = DIV_Y_ABT;
            if (marker[1]?.trim()) rec.plac2 = marker[1].trim();
        }
        return { rec, note: hat, xref };
    }
    const wm = compactDates(t.trim()).match(WEDDING_RE);
    if (!wm) return { err: "не распознаны даты свадьбы" };
    const b = wdate(wm, 1, " свадьбы");
    if (b.error) return { err: b.error };
    const rec = { d: b.d };
    if (b.abt) rec.abt = b.abt;
    if (wm[5] !== undefined) rec.plac = wm[5].trim();
    if (wm[6] !== undefined) {
        const b2 = wdate(wm, 6, " развода");
        if (b2.error) return { err: b2.error };
        rec.dd = b2.d;
        if (b2.abt) rec.dabt = b2.abt;
    }
    if (wm[10] !== undefined) rec[rec.dd ? "plac2" : "plac"] = wm[10].trim();
    const note = wm[11] ? wm[11].trim() : "";
    return { rec, note: note && hat ? note + " " + hat : (note || hat), xref };
}

// строки → семантика: { persons, weddings, children, errors }
// persons[i]: {sex:'M'|'F'|null, rec:{n,d,...}|{n}, note, nameOnly, spouseLine}
// weddings[i]: {m: idx|null, f: idx|null, rec:{d,plac,dd,plac2}, note}
// children[i]: {c: idx, m: idx|null, f: idx|null, w: wedding index|null, o: owner index}
//
// Семантика пар: «+»×n (дата или пустой хвост) открывает свадьбу владельца
// глубины n−1 и ждёт вторую половину — строкой ниже без маркера. Привязка —
// строго к семье этой глубины на стеке (глубины на стеке строго растут, семья
// одна — без подбора и проверок возраста/живости). Каждая свадьба открывает
// новую семью только с владельцем. Половины нет — свадьба односторонняя (в т.ч.
// бездатная «+»: после полной пары открывает новый брак с неизвестной
// половиной — дети ниже принадлежат ему).
function parseTree(text) {
    const errors = [], persons = [], weddings = [], children = [];
    // A wrapper heading/comment must not hide the radius export's safety mark.
    const noGraft = String(text).replace(/^\uFEFF/, "").split(/\r?\n/)
        .some(l => l.trim().toLowerCase() === NOT_FOR_GRAFT);
    const stack = []; // открытые семьи: {depth, m, f, o} — глубины строго растут; o — владелец
    let pw = null;    // открытое «+»: {wIdx, depth, spi|null, line}
    let ln = 0;
    // Каждая + начинает новую семью владельца; S=null оставляет её односторонней.
    const bindW = (wIdx, S, depth) => {
        const wr = weddings[wIdx];
        let j = -1; // глубины на стеке строго растут — семья depth единственная
        for (let i = stack.length - 1; i >= 0; i--)
            if (stack[i].depth === depth) { j = i; break; }
        if (j < 0) return false;
        stack.length = j + 1; // глубже — законченные поддеревья
        const owner = stack[j].o;
        const ownM = persons[owner].sex === "M";
        const fam = { depth, o: owner, m: ownM ? owner : null, f: ownM ? null : owner, w: wIdx };
        stack[j] = fam;
        if (S !== null) {
            persons[S].sex = ownM ? "F" : "M";
            fam[ownM ? "f" : "m"] = S;
        }
        wr.m = fam.m ?? null;
        wr.f = fam.f ?? null;
        return true;
    };
    // закрыть открытое «+»: без половины — свадьба одностороняя (дата или
    // без); при полной семье — копия только с владельцем (новый брак)
    const flushPw = () => {
        if (pw === null) return;
        if (pw.spi === null && !bindW(pw.wIdx, null, pw.depth, pw.line))
            errors.push({ line: pw.line, msg: "свадьба без подходящей пары" });
        pw = null;
    };
    for (const raw of String(text).split(/\r?\n/)) {
        ln++;
        const line = raw.split("#", 1)[0].replace(/\t/g, " ").trim(); // # wins over ^
        if (!line || /^\s*#/.test(line)) continue; // пустые и комментарии — мимо
        const it = parseTreeLine(line, noGraft);
        if (it.k === "err") { errors.push({ line: ln, msg: it.msg }); continue; }
        if (it.k === "p") {
            // Маркированная персона никогда не занимает слот супруга.
            flushPw();
            const idx = persons.push({ sex: it.sex, rec: it.rec, note: it.note, nameOnly: !!it.nameOnly,
                spouseLine: false }) - 1;
            const d = it.depth;
            while (stack.length && stack[stack.length - 1].depth >= d) stack.pop();
            const top = stack[stack.length - 1];
            if (top && top.depth === d - 1)
                children.push({ c: idx, m: top.m ?? null, f: top.f ?? null, w: top.w ?? null, o: top.o });
            else if (d > 0)
                errors.push({ line: ln, msg: "нет родителей на глубине " + (d - 1) });
            stack.push({ depth: d, m: it.sex === "M" ? idx : null, f: it.sex === "F" ? idx : null, o: idx });
            continue;
        }
        if (it.k === "sp") { // имя без маркера — вторая половина открытой «+»-свадьбы
            if (pw === null) {
                errors.push({ line: ln, msg: "имя без маркера — только вторая половина «+»-свадьбы" });
                continue;
            }
            if (pw.spi !== null) {
                errors.push({ line: ln, msg: "у свадьбы (стр " + pw.line + ") уже есть вторая половина" });
                continue;
            }
            pw.spi = persons.push({ sex: null, rec: it.rec, note: it.note,
                nameOnly: !!it.nameOnly, spouseLine: true }) - 1;
            if (!bindW(pw.wIdx, pw.spi, pw.depth, ln))
                errors.push({ line: ln, msg: "свадьба без подходящей пары" });
            pw = null;
            continue;
        }
        // «+»×n-свадьба (дата известна или пустая): половина — строкой ниже,
        // датная без половины остаётся одностороней
        if (pw !== null) flushPw();
        const wIdx = weddings.push({ m: null, f: null, rec: it.rec, note: it.note, ...(it.xref ? { xref: it.xref } : {}) }) - 1;
        pw = { wIdx, depth: it.depth, spi: null, line: ln };
    }
    flushPw();
    return { persons, weddings, children, errors, noGraft };
}

// ===================== РОСПИСЬ → CSV (Excel) =====================
// «Древо чата.ged.csv» — преобразование текста росписи в таблицу с табами
// (ВК-копия дословно — lunarreturns.js, packToCsv):
//   - строки, начинающиеся с «#» (метка NOT_FOR_GRAFT, комментарии), — мимо;
//     «#» внутри строки — обрезка от «#» до конца строки;
//   - маркер пола не клеится к имени («=Имя» Excel считает формулой):
//     сначала считается максимальная глубина префиксов росписи (maxDepth);
//     строка глубины n — maxDepth−n пустых ячеек, затем символы префикса
//     по одному в каждой колонке («--» → «-\t-»), затем Имя — у всех строк
//     в колонке maxDepth+1 (выровнено слева), глубина видна по дефисам
//     у правого края структуры; строке-половине без маркера — maxDepth
//     пустых ячеек (колонка имени та же);
//   - поля — свои ячейки, разделитель таб; перед датой рождения/смерти/
//     свадьбы/развода и перед каждым местом — таб, отсутствие поля —
//     пустая ячейка (резерв); скобки у мест снимаются; время остаётся
//     в ячейке даты рождения; порядок ячеек персоны: имя, ДР, место,
//     ДС, место смерти, примечание; свадьбы — те же колонки: ячейка имени
//     пуста, дата свадьбы в колонке ДР, место свадьбы в колонке места ДР,
//     дата развода в колонке ДС, место развода в колонке места смерти;
//   - первый «^» строки — таб примечания (внутренние «^» — как есть).
function packToCsv(pack) {
    const lines = String(pack).replace(/^\uFEFF/, '').split(/\r?\n/);
    return Array.from(packCsvRecords(() => lines)).join('\n');
}

function* packCsvRecords(lines, check = () => {}) {
    for (const cells of packTableRows(lines, check)) yield cells.join('\t');
}

function* packTableRows(lines, check = () => {}, { header = false } = {}) {
    const DATE = /(?:\d{4}(?:-\d{2}(?:-\d{2})?)?[?=<~>]?|\*(?=\s|$))/;
    const PAREN = /^\([^)]*\)/;
    // CSV needs the same column width for every row; keep only the depth on the first pass.
    let maxDepth = 0;
    function* rows(checkDepth) {
        for (const raw of lines()) {
            if (checkDepth) check();
            if (!raw.trim() || /^#/.test(raw.trim())) continue;
            const hi = raw.indexOf('#');
            const line = hi >= 0 ? raw.slice(0, hi).trimEnd() : raw;
            if (!line.trim()) continue;
            const mm = line.match(/^([-+=]+)(.*)$/);
            yield [mm, mm ? mm[2] : line];
        }
    }
    for (const [mm] of rows(true)) if (mm && mm[1].length > maxDepth) maxDepth = mm[1].length;
    for (const [mm, rest] of rows()) {
        if (header) {
            yield Array.from({ length: maxDepth }, (_, i) => String(maxDepth - 1 - i).padStart(5, '0'))
                .concat('Имя', 'Дата рождения / свадьбы', 'Место рождения / свадьбы',
                    'Дата смерти / развода', 'Место смерти / развода', 'Примечание', 'ID семьи');
            header = false;
        }
        // пустые ячейки до глубины, затем символы префикса по одному
        // («--» → «-\t-») и таб имени — имена в колонке maxDepth+1;
        // строка-половина без маркера — только pad, без таба имени
        const lead = mm ? mm[1].split('') : [];
        const cells = Array(maxDepth - lead.length).fill('').concat(lead);
        // примечание: первый «^» — граница ячейки, дальше дословно
        const nIdx = rest.indexOf("^");
        let body = rest, note = "";
        if (nIdx >= 0) { body = rest.slice(0, nIdx).trimEnd(); note = rest.slice(nIdx + 1); }
        if (!mm || mm[1][0] !== "+") {
            // персона/половина: маркеры глубины, имя, ДР [+ время], (место), ДС, (место)
            let name = body.trim(), bd = "", bp = "", dd = "", dp = "";
            const di = body.search(DATE);
            if (di >= 0) {
                name = body.slice(0, di).trim();
                let i = di;
                bd = DATE.exec(body.slice(i))[0];
                i += bd.length;
                while (body[i] === " ") i++;
                const tm = /^\d{1,2}:\d{2}/.exec(body.slice(i));
                if (tm) { bd += " " + tm[0]; i += tm[0].length; }
                while (body[i] === " ") i++;
                const pm = PAREN.exec(body.slice(i));
                if (pm) { bp = pm[0].slice(1, -1); i += pm[0].length; }
                while (body[i] === " ") i++;
                const dm2 = /^(?:\/(?=\s|$)|\d{4}(?:-\d{2}(?:-\d{2})?)?[?=<~>]?)/.exec(body.slice(i));
                if (dm2) { dd = dm2[0]; i += dd.length; }
                while (body[i] === " ") i++;
                const dt = /^\d{1,2}:\d{2}/.exec(body.slice(i));
                if (dd && dd !== '/' && dt) { dd += ' ' + dt[0]; i += dt[0].length; }
                while (body[i] === " ") i++;
                const pm2 = PAREN.exec(body.slice(i));
                if (pm2) dp = pm2[0].slice(1, -1);
            }
            yield cells.concat(name, bd, bp, dd, dp, note);
        } else {
            const parsed = body.trim() ? weddingRecOf(body) : { rec: {} };
            const r = parsed.rec || {};
            const { approxOut } = require('./text.cjs');
            const wd = r.d ? approxOut(r.d, r.abt) : "", dv = r.dd ? approxOut(r.dd, r.dabt) : r.dabt === DIV_Y_ABT ? '/' : '';
            const wp = r.plac || "", dp = r.plac2 || "";
            cells.push('', wd, wp, dv, dp, note);
            if (parsed.xref) cells.push('~' + parsed.xref);
            yield cells;
        }
    }
}



// контент файла для перелива: BOM + метка «не для прививки», если роспись её ещё не несёт
const withGraftMark = t =>
    t.replace(/^\uFEFF/, "").trimStart().toLowerCase().startsWith(NOT_FOR_GRAFT.toLowerCase())
        ? t : NOT_FOR_GRAFT + "\n" + t;

const FLAT_FILE_SUFFIX = /\.gedcom$/i;

const flatExportFilename = name => name.replace(/\.ged\.txt$/, '.gedcom').replace(/\.ged\.csv$/, '.csv');

// CSV is lazy so its preparation can fail independently of the TXT export.
function chatFlatArtifacts(pack) {
    const content = withGraftMark(pack.replace(/^\uFEFF/, ""));
    return {
        txt: { name: "Древо чата.ged.txt", type: "text/plain", content: "\uFEFF" + content },
        csv: () => ({ name: "Древо чата.ged.csv", type: "text/csv",
            content: "\uFEFF" + packToCsv(content) }),
    };
}

// File imports only: strip private fields after parsing/timezone conversion.
function trimImport(data) {
    const initials = name => String(name).trim().split(/\s+/u)
        .map(word => Array.from(word)[0] || '').join('');
    const strip = rec => {
        if (!rec) return;
        delete rec.plac;
        delete rec.plac2;
        delete rec.note;
    };
    if (data.persons) {
        const names = new Map(), used = new Map();
        for (const p of data.persons) {
            const key = JSON.stringify([p.rec.n, p.rec.d]);
            if (!names.has(key)) {
                const name = initials(p.rec.n), collision = JSON.stringify([name, p.rec.d]);
                const count = (used.get(collision) || 0) + 1;
                used.set(collision, count);
                names.set(key, name + (count > 1 ? ' ~trim' + count : ''));
            }
            p.rec.n = names.get(key);
            strip(p.rec);
            delete p.note;
        }
        for (const w of data.weddings) { strip(w.rec); delete w.note; }
    } else {
        for (const p of data.indis) {
            p.name = initials(p.name);
            delete p.note;
            for (const event of [p.birt, p.deat, p.buri]) strip(event);
        }
        for (const f of data.fams) {
            delete f.note;
            strip(f.marr); strip(f.div);
        }
    }
    return data;
}

// ——— общий канон: экспорт (shorthand-идентификаторы под cjs-module-lexer)
// NOT_FOR_GRAFT экспортируется: роспись метит платформенный chatFlatText
// (bot.js для ТГ, инлайн ВК), sendGedArtifacts ВК режет перелив по метке;
// у bot.js своя идентичная копия как точка реэкспорта для ТГ-хендлеров
module.exports = { zoneDiff, eventToMsk, localEvent, NOT_FOR_GRAFT, FLAT_FILE_SUFFIX, flatExportFilename, chatFlatArtifacts, decodeGedcom, eventMapLink, gedNoteLines, gedText, gedFictiveDates, gedStats, packToCsv, packCsvRecords, packTableRows, parseEventNote, parseGedcom, parseTree, parseTreeLine, parseTrigger, trimImport, withGraftMark, hideEventNotes, dateYearAbt };
