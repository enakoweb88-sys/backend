import { Module } from '@nestjs/common';
import { DevicesController } from './devices.controller';
import { EmployeesController } from './employees.controller';
import { EmployeesService } from './employees.service';
import { DepartmentsController } from './departments.controller';

@Module({
  controllers: [EmployeesController, DepartmentsController, DevicesController],
  providers: [EmployeesService],
  exports: [EmployeesService],
})
export class EmployeesModule {}
