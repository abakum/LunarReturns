.PHONY: vk tg wb tgc

vk:
	sudo ./lunarreturns-install.sh
	sudo journalctl -u lunarreturns.service -f

tg:
	sudo bash ./lunarreturns-tg-install.sh
	sudo journalctl -u lunarreturns-tg.service -f

wb:
	sudo bash ./lunarreturns-wb-install.sh
	sudo journalctl -u lunarreturns-wb.service -f

tgc:
	bash dev/deploy-tgcloud-local.sh
