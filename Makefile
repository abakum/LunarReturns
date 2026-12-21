.PHONY: vk tg wb

vk:
	sudo ./lunarreturns-install.sh
	sudo journalctl -u lunarreturns.service -f

tg:
	sudo bash ./lunarreturns-tg-install.sh
	sudo journalctl -u lunarreturns-tg.service -f

wb:
	sudo bash ./lunarreturns-wb-install.sh
	sudo journalctl -u lunarreturns-wb.service -f
